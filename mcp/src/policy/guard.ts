import { randomUUID } from "node:crypto";
import { InputError, PaymentFailedError, type PaymentSent, type PhoenixdClient } from "../phoenixd/client.js";
import type { VaultClient } from "../vault/client.js";
import { NOT_CONFIGURED, VaultError } from "../vault/lnurl.js";
import { engineError, loadPolicy, toolMode, type Decision, type Mode, type PolicyEngine } from "./engine.js";
import { Ledger, type Hold } from "./ledger.js";
import { acquireLock } from "./lock.js";
import { reconcile, restore } from "./restore.js";
import { dailySpend, heldSpend, history, normalizeInvoice } from "./snapshot.js";

export type Kind = "read" | "write" | "spend";
export type GuardedCall = { tool: string; kind: Kind; args: Record<string, unknown>; tools: string[] };
export type Context = {
  /** The arguments as judged. */
  args: Record<string, unknown>;
  decisionId: string;
  /** Call before each signature and payment: the policy may have changed. */
  authorize: () => Promise<void>;
};
export type PaperResult = { paper: true; decision: "allow"; cost_sat: number; would_call: string };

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

const PAPER_CALLS: Record<string, string> = { pay_invoice: "payinvoice", commit: "lnurlauth, payinvoice" };

type Spend = { paymentHash?: string; invoice?: { chain: string; amount_msat: number | null; payment_hash: string } };
type Outcome = { status: string; sat?: number | undefined; paymentId?: string; ledger: "settle" | "release" | "keep" };
type Taken = { hash: string; before: Hold | undefined };

export type GuardOptions = {
  engine: PolicyEngine;
  phoenixd: PhoenixdClient;
  vault?: VaultClient | undefined;
  config: string;
  stateDir: string;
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
  private readonly active = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();
  private lock: Awaited<ReturnType<typeof acquireLock>>;

  constructor(private readonly options: GuardOptions) {
    this.ledger = new Ledger(`${options.stateDir}/holds.json`, this.session);
    this.paper = new Ledger(`${options.stateDir}/paper-holds.json`, this.session);
  }

  async start(): Promise<void> {
    try {
      this.lock = await acquireLock(`${this.options.stateDir}/spend.lock`);
      if (this.lock) await restore(this.ledger, this.options.phoenixd);
      else console.error("Spending is off: another process holds the spend lock.");
    } catch {
      console.error("Policy state could not be restored. Spends are denied until it can be read.");
    }
  }

  close(): void { this.lock?.release(); }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  async run(call: GuardedCall, work: (context: Context) => Promise<unknown>): Promise<unknown> {
    const args = typeof call.args.invoice === "string" && call.tool === "pay_invoice"
      ? { ...call.args, invoice: normalizeInvoice(call.args.invoice) } : call.args;
    if (call.kind === "read") {
      const decision = await this.decide(call, args, {});
      if (decision.decision !== "allow" && decision.mode !== "observe") throw denied(decision);
      return work({ args, decisionId: decision.decision_id, authorize: async () => {} });
    }
    const admitted = await this.serialize(() => this.admit(call, args));
    if ("paper" in admitted) return admitted;
    const { decision, taken, spend } = admitted;
    const authorize = async () => {
      if (decision.mode !== "paper" && toolMode(await loadPolicy(this.options.config), call.tool) === "paper") {
        throw new PolicyDenied("mode_changed", "", "the policy switched to paper during this call");
      }
    };
    let result: unknown, failure: { error: unknown } | undefined;
    try {
      result = await work({ args, decisionId: decision.decision_id, authorize });
    } catch (error) {
      failure = { error };
    }
    const outcome = this.outcome(call, spend, result, failure);
    await this.serialize(() => this.finish(taken, outcome)).catch(() => console.error("A hold could not be updated. It stays as it is."));
    await this.options.engine.record("outcome", {
      decision_id: decision.decision_id, session_id: this.session, tool: call.tool, mode: decision.mode,
      cost_sat: decision.cost_sat, status: outcome.status,
    });
    if (failure) throw failure.error;
    return result;
  }

  private async decide(call: GuardedCall, args: unknown, state: object): Promise<Decision> {
    return this.options.engine.decide({
      session: this.session, tool: call.tool, args,
      snapshot: { now: Date.now(), ...state, tools: call.tools },
    });
  }

  private async admit(call: GuardedCall, args: Record<string, unknown>): Promise<PaperResult | { decision: Decision; taken: Taken | undefined; spend: Spend }> {
    if (call.kind === "spend" && !this.lock?.held()) {
      throw new PolicyDenied("spend_lock", "", "another process holds the spend lock, so this one cannot spend");
    }
    const mode = toolMode(await loadPolicy(this.options.config), call.tool);
    const ledger = mode === "paper" ? this.paper : this.ledger;
    let state: Record<string, unknown> = {}, spend: Spend = {};
    if (call.kind === "spend") ({ state, spend } = await this.read(call, args, mode));
    else if (mode === "observe") state = await this.nodeChain();
    let decision = await this.decide(call, args, state);
    if (call.kind === "spend" && decision.code !== "engine_error" && (decision.mode === "paper") !== (mode === "paper")) {
      decision = engineError("the policy changed while the call was judged");
    }
    if (decision.code === "engine_error" || (decision.decision !== "allow" && decision.mode !== "observe")) throw denied(decision);

    const record = { decision_id: decision.decision_id, session_id: this.session, tool: call.tool, mode: decision.mode, cost_sat: decision.cost_sat };
    const hash = spend.paymentHash;
    const before = call.kind === "spend" && hash ? (await ledger.read()).find(hold => hold.paymentHash === hash) : undefined;
    const hold: Hold | undefined = call.kind === "spend" && hash && decision.cost_sat > 0
      // An observed deny must not touch what an earlier call left, and neither
      // does a commit on the hash of a direct payment.
      && !(before && (decision.decision !== "allow" || before.tool !== call.tool || before.status === "settled"))
      ? { paymentHash: hash, tool: call.tool, session: this.session, decisionId: decision.decision_id, sat: decision.cost_sat, status: "open", at: Date.now() }
      : undefined;

    if (decision.mode === "paper") {
      if (hold) {
        await ledger.put(hold);
        await ledger.settle(hold.paymentHash, hold.sat);
      }
      await this.options.engine.record("outcome", { ...record, status: "paper" });
      return { paper: true, decision: "allow", cost_sat: decision.cost_sat, would_call: PAPER_CALLS[call.tool] ?? call.tool };
    }
    if (hold) await ledger.put(hold);
    if (!await this.options.engine.record("intent", record)) {
      if (hold) await ledger.restore(hold.paymentHash, before);
      throw new PolicyDenied("audit_unavailable", "", "the intent could not be recorded");
    }
    const taken = hash && (hold || (before && before.tool === call.tool && decision.decision === "allow")) ? { hash, before } : undefined;
    if (taken) this.active.set(taken.hash, (this.active.get(taken.hash) ?? 0) + 1);
    return { decision, taken, spend };
  }

  private async nodeChain(): Promise<Record<string, unknown>> {
    const info = await this.options.phoenixd.getInfo().catch(() => undefined);
    return info ? { node_chain: info.chain } : {};
  }

  private async read(call: GuardedCall, args: Record<string, unknown>, mode: Mode): Promise<{ state: Record<string, unknown>; spend: Spend }> {
    const { phoenixd, vault } = this.options;
    const ledger = mode === "paper" ? this.paper : this.ledger;
    if (call.tool === "commit" && !vault) throw new VaultError(NOT_CONFIGURED);
    const batch = call.tool === "commit" ? vault!.peek(String(args.accAbstOpK1)) : undefined;
    await reconcile(this.ledger, phoenixd, hash => this.active.has(hash)).catch(() => {});
    const state: Record<string, unknown> = await this.nodeChain();
    const spend: Spend = {};

    const invoice = batch ? undefined : typeof args.invoice === "string" ? await phoenixd.decodeInvoice(args.invoice).catch(() => undefined) : undefined;
    if (batch) spend.invoice = { chain: String(state.node_chain), amount_msat: batch.feeSat * 1000, payment_hash: batch.paymentHash.toLowerCase() };
    else if (invoice?.paymentHash) spend.invoice = { chain: invoice.chain, amount_msat: invoice.amount ?? null, payment_hash: invoice.paymentHash.toLowerCase() };
    const hash = spend.invoice?.payment_hash;
    if (hash && /^[0-9a-f]{64}$/.test(hash)) spend.paymentHash = hash;
    if (spend.invoice) state.invoice = spend.invoice;

    const holds = await ledger.read().catch(() => undefined);
    const status = hash ? await phoenixd.getOutgoingByHash(hash).then(result => result.status, () => undefined) : undefined;
    if (batch) state.batch = { fee_paid: batch.paid || status === "succeeded" };
    else {
      const known = holds?.find(hold => hold.paymentHash === hash);
      // A payment that is held here may be unknown to Phoenixd for now.
      const outgoing = !known ? status : mode === "paper" ? "succeeded"
        : known.status !== "settled" && (status === "none" || status === "failed") ? "pending" : status;
      if (outgoing) state.outgoing_status = outgoing;
    }
    if (holds) {
      const own = batch ? holds.find(hold => hold.paymentHash === hash && hold.tool === call.tool)?.paymentHash : undefined;
      const rows = mode === "paper" ? [] : await history(phoenixd).catch(() => undefined);
      if (rows) state.spent = { session_sat: ledger.sessionSat, daily_sat: dailySpend(rows, holds), held_sat: heldSpend(holds, own) };
      state.open_unknown = holds.filter(hold => hold.status === "unknown").map(hold => hold.paymentHash);
    }
    return { state, spend };
  }

  private outcome(call: GuardedCall, spend: Spend, result: unknown, failure: { error: unknown } | undefined): Outcome {
    if (call.kind !== "spend") return { status: failure ? "failed" : "succeeded", ledger: "keep" };
    if (call.tool === "commit") {
      const status = (result as { status?: unknown } | undefined)?.status;
      if (status === "payment_failed") return { status, ledger: "release" };
      if (status === "committed" || status === "pending") return { status, ledger: "settle" };
      if (!failure) return { status: "payment_unknown", ledger: "keep" };
      let batch: { paid: boolean; attempted: boolean } | undefined;
      try { batch = this.options.vault?.peek(String(call.args.accAbstOpK1)); } catch { /* Gone: nothing is known. */ }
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
    const spend_enabled = this.lock?.held() ?? false;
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
    };
  }
}
