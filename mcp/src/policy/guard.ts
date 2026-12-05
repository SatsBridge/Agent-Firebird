import { randomUUID } from "node:crypto";
import { Activity } from "../activity.js";
import { loadTokens, tokensPath } from "../tokens.js";
import { InputError, PaymentFailedError, type OutgoingPayment, type PaymentSent, type PhoenixdClient } from "../phoenixd/client.js";
import type { ChainBalances } from "../vault/chain.js";
import type { Owner, VaultClient } from "../vault/client.js";
import { DEFAULT_SLIPPAGE_BPS, swapsOf, type SnapshotQuote, type SwapPlan, type SwapRequest } from "../vault/swap.js";
import type { WireCall } from "../vault/security.js";
import { APPROVAL_MS, ApprovalNeeded, Questions, type Approval } from "./approval.js";
import { NOT_CONFIGURED, VaultError } from "../vault/lnurl.js";
import { engineError, loadPolicy, toolMode, type Decision, type EngineRecord, type Mode, type Policy, type PolicyEngine } from "./engine.js";
import { EvmLedger, evmSpent, type Amounts, type EvmHold } from "./evm-ledger.js";
import { Ledger, type Hold } from "./ledger.js";
import { acquireLock } from "./lock.js";
import { apply, probe, restore, type Finding } from "./restore.js";
import { dailySpend, heldSpend, history, normalizeInvoice } from "./snapshot.js";

export type Kind = "read" | "write" | "spend";
export type GuardedCall = {
  tool: string; kind: Kind; args: Record<string, unknown>; tools: string[]; approval?: Approval;
  /** The accAbstOpK1 of the batch that commit or deploy_vault signs and pays. Set by the guard. */
  batch?: string;
  /** Set only inside the server: whose batch commit may sign. */
  owner?: Owner;
  /** Set only inside the server: a floor above the one of the slippage. */
  minOut?: string;
};
export type Context = {
  /** The arguments as judged. */
  args: Record<string, unknown>;
  decisionId: string;
  /** Call before each signature and payment: the policy or the lock may have changed. */
  authorize: () => Promise<void>;
  /** The lock alone, for the last step before a payment. */
  owned: () => Promise<void>;
  /** The swap of prepare_swap, as judged. */
  plan?: SwapPlan | undefined;
  /** The batch of commit or deploy_vault, as judged. */
  batch?: string | undefined;
};
export type PaperResult = { paper: true; decision: "allow" | "ask"; cost_sat: number; would_call: string };

export interface Guard {
  run(call: GuardedCall, work: (context: Context) => Promise<unknown>): Promise<unknown>;
  describe(): Promise<unknown>;
}

export class PolicyDenied extends Error {
  constructor(readonly code: string, readonly matchedBy: string, readonly reason: string) {
    super(reason);
    this.name = "PolicyDenied";
  }
}
const denied = (d: Decision) => new PolicyDenied(d.code, d.matched_by, d.reason);

const PAPER_CALLS: Record<string, string> = { pay_invoice: "payinvoice", commit: "lnurlauth, payinvoice", deploy_vault: "lnurlauth, payinvoice" };

type Spend = { paymentHash?: string; operation?: string; invoice?: { chain: string; amount_msat: number | null; payment_hash: string } };
type Outcome = { status: string; sat?: number | undefined; paymentId?: string; ledger: "settle" | "release" | "keep" };
type Taken = { hash: string; before: Hold | undefined };
type Chain = { balances?: ChainBalances | undefined; quotes?: SnapshotQuote[] | undefined; plan?: SwapPlan | undefined };
type Admitted = { decision: Decision; taken: Taken | undefined; permit: string | undefined; spend: Spend };
/** Read from Phoenixd before the queue, so that a slow node does not hold it. */
type Node = {
  chain?: Record<string, unknown> | undefined;
  spend?: {
    found: Finding[];
    /** The takes of each hash before the holds were read. */
    takes: Map<string, number>;
    spend: Spend;
    status: string | undefined;
    rows: OutgoingPayment[] | undefined;
  } | undefined;
};
const BALANCE_RULE = "A batch that moves more than the Safe holds, by Helios, is denied (insufficient_balance). A heuristic: what the batch brings in does not count, nothing is reserved between batches, and gas is paid by the paymaster.";
const RAW_CALLS = "Of a raw call only the target and the native value are checked: it can still spend tokens or grant rights.";

export type GuardOptions = {
  engine: PolicyEngine;
  phoenixd: PhoenixdClient;
  vault?: VaultClient | undefined;
  config: string;
  stateDir: string;
  approvalMs?: number | undefined;
  tokensFile?: string | undefined;
};

export async function createGuard(options: GuardOptions): Promise<PolicyGuard> {
  const guard = new PolicyGuard(options);
  await guard.start();
  return guard;
}

export class PolicyGuard implements Guard {
  private readonly session = randomUUID();
  private readonly ledger: Ledger;
  private readonly paper: Ledger;
  private readonly evm: EvmLedger;
  private readonly paperEvm: EvmLedger;
  private readonly active = new Map<string, number>();
  /** Admitted spends of each hash since the start. Never lowered. */
  private readonly takes = new Map<string, number>();
  private readonly signing = new Map<string, { calls: number; before: EvmHold | undefined }>();
  private readonly questions: Questions;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly work = new Activity();
  private lock: Awaited<ReturnType<typeof acquireLock>>;
  private reportLost!: () => void;
  /** Resolves if a spend lock that this process had is lost. */
  readonly lost = new Promise<void>(resolve => { this.reportLost = resolve; });

  constructor(private readonly options: GuardOptions) {
    const owned = () => this.assertOwned();
    this.ledger = new Ledger(`${options.stateDir}/holds.json`, this.session, owned);
    this.paper = new Ledger(`${options.stateDir}/paper-holds.json`, this.session, owned);
    this.evm = new EvmLedger(`${options.stateDir}/evm-holds.json`, owned);
    this.paperEvm = new EvmLedger(`${options.stateDir}/paper-evm-holds.json`, owned);
    this.questions = new Questions(options.approvalMs ?? APPROVAL_MS);
  }

  async start(): Promise<void> {
    try {
      this.lock = await acquireLock(`${this.options.stateDir}/spend.lock`);
      if (!this.lock) return console.error("Spending is off: another process holds the spend lock.");
      void this.lock.lost.then(this.reportLost);
      await restore(this.ledger, this.options.phoenixd);
    } catch {
      // Without the restored state nothing may be spent; the lock goes to who can restore it.
      if (this.lock?.held()) await this.lock.release();
      console.error("Policy state could not be restored. Spending is off until a restart that can read it.");
    }
  }

  /** Takes no new call, waits for the started ones and their writes, then frees the lock. */
  async close(): Promise<void> {
    this.work.stop();
    await this.work.drain({ drainMs: Infinity });
    await this.queue;
    await this.lock?.release();
  }

  spendEnabled(): boolean { return this.lock?.held() ?? false; }

  /** Before a signature, a payment or a write of state. The lock can still be lost right after. */
  async assertOwned(): Promise<void> {
    if (!await this.lock?.verify()) {
      throw new PolicyDenied("spend_lock", "", "the spend lock is not held, so nothing more is signed, paid or written");
    }
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  async run(request: GuardedCall, work: (context: Context) => Promise<unknown>): Promise<unknown> {
    return this.work.run(false, () => this.guarded(request, work));
  }

  private async guarded(request: GuardedCall, work: (context: Context) => Promise<unknown>): Promise<unknown> {
    const owned = () => this.assertOwned();
    const args = typeof request.args.invoice === "string" && request.tool === "pay_invoice"
      ? { ...request.args, invoice: normalizeInvoice(request.args.invoice) } : request.args;
    if (request.kind === "read") {
      const decision = await this.decide(request, args, {});
      if (decision.decision !== "allow" && decision.mode !== "observe") throw denied(decision);
      return work({ args, decisionId: decision.decision_id, authorize: async () => {}, owned });
    }
    const batch = await this.batchOf(request);
    const call: GuardedCall = batch ? { ...request, batch } : request;
    const approved = call.approval?.answer ? await this.agreed(call.tool, call.approval.answer) : undefined;
    // Read outside the queue: Helios may be slow, and nothing is reserved against a balance.
    const plan = call.tool === "prepare_swap" ? await this.planSwap(args, call.minOut) : undefined;
    const [balances, quotes] = await Promise.all([this.chainBalances(call.tool, args, plan), this.swapQuotes(call.tool, args)]);
    const chain: Chain = { balances, quotes: plan?.quotes ?? quotes, plan };
    const node: Node = call.kind === "spend" ? await this.readSpend(call, args)
      : call.kind === "write" && await this.modeOf(call.tool) === "observe" ? { chain: await this.nodeChain() } : {};
    let admitted = await this.serialize(() => this.admit(call, args, approved, chain, node));
    // The policy switched to observe after the mode was read: read the node and queue again.
    while (admitted === "node_chain") {
      node.chain = await this.nodeChain();
      admitted = await this.serialize(() => this.admit(call, args, approved, chain, node));
    }
    if ("paper" in admitted) return admitted;
    const { decision, taken, permit, spend } = admitted;
    const authorize = async () => {
      if (decision.mode !== "paper" && toolMode(await loadPolicy(this.options.config), call.tool) === "paper") {
        throw new PolicyDenied("mode_changed", "", "the policy switched to paper during this call");
      }
      if (call.kind === "spend") await owned();
    };
    let result: unknown, failure: { error: unknown } | undefined;
    try {
      result = await work({ args, decisionId: decision.decision_id, authorize, owned, plan, batch: call.batch });
    } catch (error) {
      failure = { error };
    }
    const outcome = this.outcome(call, spend, result, failure);
    const failed = () => console.error("A hold could not be updated. It stays as it is.");
    await this.serialize(() => this.finish(taken, outcome)).catch(failed);
    await this.serialize(() => this.finishPermit(call, permit)).catch(failed);
    await this.options.engine.record("outcome", {
      decision_id: decision.decision_id, session_id: this.session, tool: call.tool, mode: decision.mode,
      cost_sat: decision.cost_sat, status: outcome.status,
    });
    if (failure) throw failure.error;
    return result;
  }

  // A deployment is prepared before it is judged: the policy needs its fee and gas.
  private async batchOf({ tool, args, owner }: GuardedCall): Promise<string | undefined> {
    if (tool === "commit") {
      const k1 = String(args.accAbstOpK1);
      this.options.vault?.requireOwner(k1, owner);
      return k1;
    }
    if (tool !== "deploy_vault") return undefined;
    if (!this.options.vault) throw new VaultError(NOT_CONFIGURED);
    if (!this.lock?.held()) throw new PolicyDenied("spend_lock", "", "another process holds the spend lock, so this one cannot spend");
    return this.options.vault.prepareDeploy();
  }

  private async decide(call: GuardedCall, args: unknown, state: object): Promise<Decision> {
    return this.options.engine.decide({
      session: this.session, tool: call.tool, args,
      snapshot: { now: Date.now(), ...state, tools: call.tools },
    });
  }

  private async agreed(tool: string, answer: NonNullable<Approval["answer"]>): Promise<string> {
    const asked = this.questions.take(answer.state);
    if (asked && asked.tool === tool && answer.accepted && !asked.late) return asked.digest;
    if (asked) await this.options.engine.record("outcome", { ...asked.record, status: "approval_declined" });
    throw new PolicyDenied("approval_declined", asked?.matchedBy ?? "", "the user did not approve the spend in time, so nothing was signed or paid");
  }

  private async ask(call: GuardedCall, decision: Decision, record: EngineRecord): Promise<never> {
    if (!call.approval?.available || !decision.approval) {
      await this.options.engine.record("outcome", { ...record, status: "approval_unavailable" });
      throw new PolicyDenied("approval_unavailable", decision.matched_by, `${decision.reason}, and this client cannot ask the user`);
    }
    const { digest, question } = decision.approval;
    throw new ApprovalNeeded(question, this.questions.add({ tool: call.tool, digest, matchedBy: decision.matched_by, record }));
  }

  private async planSwap(args: Record<string, unknown>, minOut: string | undefined): Promise<SwapPlan> {
    const { vault, config } = this.options;
    if (!vault) throw new VaultError(NOT_CONFIGURED);
    const request = args as SwapRequest;
    const ceiling = (await loadPolicy(config))?.mcp.evm.swaps?.max_slippage_bps ?? DEFAULT_SLIPPAGE_BPS;
    return vault.planSwap({ ...request, minOut }, request.slippageBps ?? Math.min(DEFAULT_SLIPPAGE_BPS, ceiling));
  }

  // A swap of a batch is judged against a fresh quote, also at commit.
  private async swapQuotes(tool: string, args: Record<string, unknown>): Promise<SnapshotQuote[] | undefined> {
    const { vault } = this.options;
    if (!vault || (tool !== "prepare_batch" && tool !== "commit")) return undefined;
    try {
      const batch = tool === "commit" ? vault.peek(String(args.accAbstOpK1)) : undefined;
      if (batch?.paid) return undefined;
      const swaps = swapsOf(batch ? batch.calls : args.calls as WireCall[]);
      return swaps.length ? await vault.quotes(swaps) : undefined;
    } catch {
      // The policy then refuses a swap that has no quote.
      return undefined;
    }
  }

  // prepare_batch has a Safe only after a login; no login is signed for a balance.
  private async chainBalances(tool: string, args: Record<string, unknown>, plan: SwapPlan | undefined): Promise<ChainBalances | undefined> {
    const { vault, config } = this.options;
    if (!vault || (tool !== "prepare_batch" && tool !== "prepare_swap" && tool !== "commit")) return undefined;
    try {
      let safe: string | undefined, calls: readonly { to: string }[];
      if (tool === "commit") {
        const batch = vault.peek(String(args.accAbstOpK1));
        if (batch.paid) return undefined;
        ({ safe, calls } = batch);
      } else {
        safe = vault.session.current?.address;
        calls = plan?.calls ?? args.calls as { to: string }[];
      }
      if (!safe) return undefined;
      const targets = new Set(calls.map(call => call.to.toLowerCase()));
      const assets = Object.keys((await loadPolicy(config))?.mcp.evm.assets ?? {});
      return await vault.balances(safe, assets.filter(asset => asset !== "native" && targets.has(asset.toLowerCase())));
    } catch {
      // The policy then judges without balances.
      return undefined;
    }
  }

  private async modeOf(tool: string): Promise<Mode> {
    return toolMode(await loadPolicy(this.options.config), tool);
  }

  private requireLock(): void {
    if (!this.lock?.held()) throw new PolicyDenied("spend_lock", "", "another process holds the spend lock, so this one cannot spend");
  }

  private async admit(call: GuardedCall, args: Record<string, unknown>, approved: string | undefined, { balances, quotes, plan }: Chain, node: Node): Promise<PaperResult | Admitted | "node_chain"> {
    if (call.kind === "spend") this.requireLock();
    const mode = await this.modeOf(call.tool);
    const ledger = mode === "paper" ? this.paper : this.ledger;
    let state: Record<string, unknown> = {}, spend: Spend = {};
    if (call.kind === "spend") ({ state, spend } = await this.read(call, mode, node));
    else {
      if (mode === "observe") {
        if (!node.chain) return "node_chain";
        state = { ...node.chain };
      }
      if (call.tool === "prepare_batch" || call.tool === "prepare_swap") state.evm = { ...await this.spentEvm(mode), ...(plan ? { calls: plan.calls } : {}) };
    }
    if (state.evm) state.evm = { ...state.evm as object, ...(balances ? { chain: balances } : {}), ...(quotes?.length ? { quotes } : {}) };
    if (approved) state.approved = approved;
    let decision = await this.decide(call, args, state);
    if (call.kind === "spend" && decision.code !== "engine_error" && (decision.mode === "paper") !== (mode === "paper")) {
      decision = engineError("the policy changed while the call was judged");
    }
    const record = { decision_id: decision.decision_id, session_id: this.session, tool: call.tool, mode: decision.mode, cost_sat: decision.cost_sat };
    // Paper simulates a yes.
    const asks = decision.decision === "ask" && call.kind === "spend";
    if (asks && decision.mode === "enforce") return this.ask(call, decision, record);
    if (decision.code === "engine_error" || (decision.decision !== "allow" && decision.mode !== "observe" && !(asks && decision.mode === "paper"))) throw denied(decision);

    const hash = spend.paymentHash;
    if (call.kind === "spend" && hash) this.takes.set(hash, (this.takes.get(hash) ?? 0) + 1);
    const before = call.kind === "spend" && hash ? (await ledger.read()).find(hold => hold.paymentHash === hash) : undefined;
    const hold: Hold | undefined = call.kind === "spend" && hash && decision.cost_sat > 0
      // An observed deny must not touch what an earlier call left, and neither
      // does a commit on the hash of a direct payment.
      && !(before && (decision.decision !== "allow" || before.tool !== call.tool || before.status === "settled"))
      ? { paymentHash: hash, tool: call.tool, session: this.session, decisionId: decision.decision_id, sat: decision.cost_sat, status: "open", at: Date.now() }
      : undefined;

    const permit: EvmHold | undefined = spend.operation && decision.evm_spend
      ? { operation: spend.operation, spend: decision.evm_spend, session: this.session, decisionId: decision.decision_id, at: Date.now() }
      : undefined;

    if (decision.mode === "paper") {
      if (permit) await this.permit(this.paperEvm, permit);
      if (hold) {
        await ledger.put(hold);
        await ledger.settle(hold.paymentHash, hold.sat);
      }
      await this.options.engine.record("outcome", { ...record, status: "paper" });
      return { paper: true, decision: asks ? "ask" : "allow", cost_sat: decision.cost_sat, would_call: PAPER_CALLS[call.tool] ?? call.tool };
    }
    if (hold) await ledger.put(hold);
    let permitted: EvmHold | undefined;
    try {
      if (permit) permitted = await this.permit(this.evm, permit);
    } catch (error) {
      if (hold) await ledger.restore(hold.paymentHash, before);
      throw error;
    }
    if (!await this.options.engine.record("intent", record)) {
      if (permit) await this.evm.restore(permit.operation, permitted);
      if (hold) await ledger.restore(hold.paymentHash, before);
      throw new PolicyDenied("audit_unavailable", "", "the intent could not be recorded");
    }
    const taken = hash && (hold || (before && before.tool === call.tool && decision.decision === "allow")) ? { hash, before } : undefined;
    if (taken) this.active.set(taken.hash, (this.active.get(taken.hash) ?? 0) + 1);
    if (permit) {
      const running = this.signing.get(permit.operation);
      if (running) running.calls++;
      else this.signing.set(permit.operation, { calls: 1, before: permitted });
    }
    return { decision, taken, permit: permit?.operation, spend };
  }

  private async permit(ledger: EvmLedger, hold: EvmHold): Promise<EvmHold | undefined> {
    return ledger.put(hold).catch(() => {
      throw new PolicyDenied("evm_hold_unavailable", "", "the EVM permission could not be saved, so nothing is signed");
    });
  }

  private async finishPermit(call: GuardedCall, operation: string | undefined): Promise<void> {
    const running = operation ? this.signing.get(operation) : undefined;
    if (!operation || !running || --running.calls) return;
    this.signing.delete(operation);
    let batch: { signed: boolean } | undefined;
    try { batch = call.batch ? this.options.vault?.peek(call.batch) : undefined; } catch { /* Gone: assume that it was signed. */ }
    if (batch && !batch.signed) await this.evm.restore(operation, running.before);
  }

  private async spentEvm(mode: Mode, except?: string): Promise<{ spent?: Amounts }> {
    const ledger = mode === "paper" ? this.paperEvm : this.evm;
    const holds = await ledger.read().catch(() => undefined);
    return holds ? { spent: evmSpent(holds, except) } : {};
  }

  private async nodeChain(): Promise<Record<string, unknown>> {
    const info = await this.options.phoenixd.getInfo().catch(() => undefined);
    return info ? { node_chain: info.chain } : {};
  }

  private async readSpend(call: GuardedCall, args: Record<string, unknown>): Promise<Node> {
    const { phoenixd, vault } = this.options;
    this.requireLock();
    if (call.batch && !vault) throw new VaultError(NOT_CONFIGURED);
    const batch = call.batch ? vault!.peek(call.batch) : undefined;
    const takes = new Map(this.takes);
    const found = await probe(this.ledger, phoenixd, hash => this.active.has(hash)).catch(() => []);
    const chain = await this.nodeChain();
    const spend: Spend = {};
    const invoice = batch ? undefined : typeof args.invoice === "string" ? await phoenixd.decodeInvoice(args.invoice).catch(() => undefined) : undefined;
    if (batch) spend.invoice = { chain: String(chain.node_chain), amount_msat: batch.feeSat * 1000, payment_hash: batch.paymentHash.toLowerCase() };
    else if (invoice?.paymentHash) spend.invoice = { chain: invoice.chain, amount_msat: invoice.amount ?? null, payment_hash: invoice.paymentHash.toLowerCase() };
    const hash = spend.invoice?.payment_hash;
    if (hash && /^[0-9a-f]{64}$/.test(hash)) spend.paymentHash = hash;
    const status = hash ? await phoenixd.getOutgoingByHash(hash).then(result => result.status, () => undefined) : undefined;
    const rows = await history(phoenixd).catch(() => undefined);
    return { chain, spend: { found, takes, spend, status, rows } };
  }

  // Inside the queue: what was read before it is judged against the ledger as it is now.
  private async read(call: GuardedCall, mode: Mode, node: Node): Promise<{ state: Record<string, unknown>; spend: Spend }> {
    const { found, takes, spend, status: seen, rows } = node.spend!;
    const ledger = mode === "paper" ? this.paper : this.ledger;
    await apply(this.ledger, found, hash => !this.active.has(hash) && this.takes.get(hash) === takes.get(hash)).catch(() => {});
    const batch = call.batch ? this.options.vault!.peek(call.batch) : undefined;
    const state: Record<string, unknown> = { ...node.chain };
    if (spend.invoice) state.invoice = spend.invoice;
    const hash = spend.invoice?.payment_hash;

    const holds = await ledger.read().catch(() => undefined);
    const known = holds?.find(hold => hold.paymentHash === hash);
    // A settled hold is newer than any status that was read before the queue.
    const status = known?.status === "settled" ? "succeeded" : seen;
    if (batch) {
      state.batch = { fee_paid: batch.paid || status === "succeeded" };
      spend.operation = batch.userOpHash.toLowerCase();
      state.evm = { safe: batch.safe, operation: batch.userOpHash, calls: batch.calls, gas: batch.gas, ...await this.spentEvm(mode, spend.operation) };
    }
    else {
      // A payment that is held here may be unknown to Phoenixd for now.
      const outgoing = !known ? status : mode === "paper" ? "succeeded"
        : known.status !== "settled" && (status === "none" || status === "failed") ? "pending" : status;
      if (outgoing) state.outgoing_status = outgoing;
    }
    if (holds) {
      const own = batch ? holds.find(hold => hold.paymentHash === hash && hold.tool === call.tool)?.paymentHash : undefined;
      if (mode === "paper" || rows) state.spent = { session_sat: ledger.sessionSat, daily_sat: dailySpend(mode === "paper" ? [] : rows!, holds), held_sat: heldSpend(holds, own) };
      state.open_unknown = holds.filter(hold => hold.status === "unknown").map(hold => hold.paymentHash);
    }
    return { state, spend };
  }

  private outcome(call: GuardedCall, spend: Spend, result: unknown, failure: { error: unknown } | undefined): Outcome {
    if (call.kind !== "spend") return { status: failure ? "failed" : "succeeded", ledger: "keep" };
    if (call.batch) {
      const status = (result as { status?: unknown } | undefined)?.status;
      if (status === "payment_failed") return { status, ledger: "release" };
      if (status === "committed" || status === "pending") return { status, ledger: "settle" };
      if (!failure) return { status: "payment_unknown", ledger: "keep" };
      let batch: { paid: boolean; attempted: boolean } | undefined;
      try { batch = this.options.vault?.peek(call.batch); } catch { /* Gone: nothing is known. */ }
      if (batch?.paid) return { status: "succeeded", ledger: "settle" };
      return batch && !batch.attempted ? { status: "failed", ledger: "release" } : { status: "unknown", ledger: "keep" };
    }
    if (!failure) {
      const sent = result as Partial<PaymentSent> | undefined;
      const paid = (sent?.recipientAmountSat ?? NaN) + (sent?.routingFeeSat ?? NaN);
      return { status: "succeeded", ledger: "settle", sat: Number.isSafeInteger(paid) ? paid : undefined, ...(sent?.paymentId ? { paymentId: sent.paymentId } : {}) };
    }
    const definite = [PaymentFailedError, InputError, PolicyDenied].some(type => failure.error instanceof type);
    return definite ? { status: "failed", ledger: "release" } : { status: "unknown", ledger: "keep" };
  }

  private async finish(taken: Taken | undefined, outcome: Outcome): Promise<void> {
    if (!taken) return;
    const others = (this.active.get(taken.hash) ?? 1) - 1;
    if (others) this.active.set(taken.hash, others);
    else this.active.delete(taken.hash);
    if (outcome.ledger === "settle") await this.ledger.settle(taken.hash, outcome.sat, outcome.paymentId);
    else if (others) return;
    else if (outcome.ledger === "release") await this.ledger.restore(taken.hash, undefined);
    else await this.ledger.change(holds => {
      const hold = holds.get(taken.hash);
      if (hold?.status === "open") hold.status = "unknown";
    });
  }

  async describe(): Promise<unknown> {
    const policy = await loadPolicy(this.options.config);
    const spend_enabled = this.spendEnabled();
    if (!policy) return { error: "the policy configuration cannot be read", spend_enabled };
    const paper = policy.mode === "paper";
    const ledger = paper ? this.paper : this.ledger;
    const spent = await Promise.all([ledger.read(), paper ? [] : history(this.options.phoenixd)])
      .then(([holds, rows]) => ({ session_sat: ledger.sessionSat, daily_sat: dailySpend(rows, holds), held_sat: heldSpend(holds) }))
      .catch(() => undefined);
    const { limits, lightning_fee_reserve, tools } = policy.mcp;
    const left = (budget: number, used: number) => Math.max(0, budget - used - spent!.held_sat);
    return {
      mode: policy.mode, policy_hash: policy.hash, limits, lightning_fee_reserve,
      tool_modes: Object.fromEntries(Object.entries(tools).flatMap(([name, tool]) => tool.mode ? [[name, tool.mode]] : [])),
      spend_enabled,
      ...(spent ? { spent, remaining: { session_sat: left(limits.session_budget_sat, spent.session_sat), daily_sat: left(limits.daily_budget_sat, spent.daily_sat) } } : {}),
      evm: await this.describeEvm(policy, paper),
    };
  }

  private async describeEvm({ mcp: { evm } }: Policy, paper: boolean): Promise<unknown> {
    const { spent } = await this.spentEvm(paper ? "paper" : "enforce");
    const left = (asset: string, daily: string) => {
      const rest = BigInt(daily) - BigInt(spent?.[asset.toLowerCase()] ?? 0);
      return String(rest > 0n ? rest : 0n);
    };
    return {
      ...evm,
      tokens: await loadTokens(this.options.tokensFile ?? tokensPath(process.env)) ?? "unreadable",
      balance_rule: BALANCE_RULE,
      ...(evm.allow_raw_calls ? { raw_calls: RAW_CALLS } : {}),
      ...(spent ? { spent, remaining_daily: Object.fromEntries(Object.entries(evm.assets).map(([asset, limits]) => [asset, left(asset, limits.max_daily)])) } : {}),
    };
  }
}
