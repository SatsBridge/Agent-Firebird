// One bounded swap by mandate. Everything that protects funds is here; when and
// how much is for the client. An operation that is not settled blocks every new
// swap, and is never signed again.
import { loadPolicy, toolMode, type Mode } from "../policy/engine.js";
import { PolicyDenied, type Guard, type PaperResult } from "../policy/guard.js";
import type { PhoenixdClient } from "../phoenixd/client.js";
import { plainText } from "../server.js";
import type { VaultClient } from "../vault/client.js";
import { VaultError } from "../vault/lnurl.js";
import { DEFAULT_SLIPPAGE_BPS, type SwapPlan } from "../vault/swap.js";
import { accountOf, close, committed, controlOf, isPaused, Journal, unclosed, type Operation, type State, type Used } from "./journal.js";
import { blockedBy, loadMandate, meetsRate, type Loaded, type Mandate } from "./mandate.js";
import { migrate } from "./migrate.js";

const DAY_MS = 86_400_000;
// The backend forgets an unpaid operation after 31 minutes.
const NEVER_PAID_MS = 35 * 60_000;
// Not measured. It limits how fast the list of used ids grows.
const BACKOFF_MS = 60_000;
const WAIT_MS = 30_000;
const LISTED = 20;
const PAUSE_NOTE = "Paused. A payment that has already started is not cancelled.";
/** Refusals that say the price is under a floor: of the caller, of the mandate or of the policy. */
const PRICE_CODES: readonly string[] = ["min_out_above_quote", "rate_below_mandate", "swap_rate_below_floor"];

const REASONS = {
  state_unreadable: "The executor journal cannot be read.",
  spend_lock: "Another process holds the spend lock.",
  mandate_off: "There is no mandate file.",
  mandate_invalid: "The mandate file is not valid.",
  disabled: "The mandate is disabled.",
  expired: "The mandate has expired.",
  revision_changed: "The mandate is not the revision that the request expects.",
  paused: "The mandate is paused.",
  not_after: "The time limit of the request has passed.",
  busy: "Another request is running.",
  open_operation: "An operation is not settled yet.",
  too_early: "The interval of the mandate has not passed.",
  backoff: "A new request has to wait after a refusal by price.",
  amount_above_mandate: "The amount is above the largest of the mandate.",
  budget: "The budget of the mandate does not cover the amount.",
  quote_failed: "No quote could be read, so nothing was started.",
  request_mismatch: "This request id was used with other parameters.",
} as const;
type RefusalCode = keyof typeof REASONS;

export type SwapRequest = { requestId: string; expectedRevision: string; amountIn: string; minOut?: string | undefined; notAfter?: string | undefined };
export type OperationView = ReturnType<typeof view>;
export type SwapResult =
  | { status: "operation"; operation: OperationView }
  | { status: "in_progress" }
  | { status: "refused"; code: RefusalCode; reason: string; retryAfter?: string };

export type ExecutorOptions = {
  guard: Guard & { spendEnabled(): boolean; assertOwned(): Promise<void> };
  vault: VaultClient;
  phoenixd: PhoenixdClient;
  config: string;
  mandateDir: string;
  stateDir: string;
  now?: () => number;
  waitMs?: number;
};

/** What the chain says about an operation, as `commit` and `get_receipts` return it. */
type Receipt = { success?: boolean; verified?: unknown; finalized?: boolean; transactionHash?: string };
type Prepared = Awaited<ReturnType<VaultClient["prepareSwap"]>>;

class Refused extends Error {
  constructor(readonly code: RefusalCode, readonly retryAfter?: number) { super(REASONS[code]); }
}
const refused = ({ code, retryAfter }: Refused): SwapResult =>
  ({ status: "refused", code, reason: REASONS[code], ...(retryAfter === undefined ? {} : { retryAfter: iso(retryAfter) }) });
const iso = (at: number) => new Date(at).toISOString();
const isPaper = (result: unknown): result is PaperResult => (result as Partial<PaperResult> | undefined)?.paper === true;
const reasonOf = (error: unknown) => error instanceof PolicyDenied ? error.reason
  : error instanceof VaultError ? error.message : "Request failed.";
const codeOf = (error: unknown, other: string) => error instanceof PolicyDenied ? error.code : other;
const denial = (code: string, reason: string) => new PolicyDenied(code, "executor", reason);
const keyOf = (name: string, requestId: string) => `${name}\n${requestId}`;
const paramsOf = (revision: string, { amountIn, minOut, notAfter }: Pick<SwapRequest, "amountIn" | "minOut" | "notAfter">) =>
  JSON.stringify([revision, amountIn, minOut ?? null, notAfter ?? null]);
const passed = (notAfter: string | undefined, now: number) => notAfter !== undefined && now >= Date.parse(notAfter);

function view({ at, slotBefore: _slot, reason, ...operation }: Operation | (Used & { reason?: string; slotBefore?: number })) {
  return { at: iso(at), ...operation, ...(reason === undefined ? {} : { reason_data: plainText(reason) }) };
}

function find(state: State, name: string, requestId: string): Operation | Used | undefined {
  const same = (item: Used) => item.name === name && item.requestId === requestId;
  return state.operations.find(same) ?? state.used.find(same);
}

/** The operation of this id. Every change may cut old ones, so no position is kept across changes. */
function operationOf(state: State, name: string, requestId: string): Operation {
  const found = state.operations.find(item => item.name === name && item.requestId === requestId);
  if (!found) throw new Error("The operation is gone from the journal.");
  return found;
}

/** Why the mandate of now does not allow an operation that was started under its revision. */
function veto(state: State, loaded: Loaded, operation: Operation, minimumOut: string, now: number): string | undefined {
  if (isPaused(state, operation.name)) return "paused";
  if (loaded.status !== "ok") return loaded.status === "off" ? "mandate_off" : "mandate_invalid";
  const { mandate, revision } = loaded;
  const blocked = blockedBy(mandate, now);
  if (blocked) return blocked;
  if (revision !== operation.revision) return "revision_changed";
  if (BigInt(operation.amountIn) > BigInt(mandate.max_amount)) return "amount_above_mandate";
  if (!meetsRate(mandate, BigInt(operation.amountIn), BigInt(minimumOut))) return "rate_below_mandate";
  if (operation.mode !== "paper" && committed(state, operation.mandateId) > BigInt(mandate.total_budget)) return "budget";
  return passed(operation.notAfter, now) ? "not_after" : undefined;
}

/** Settles an operation by its receipt, if that receipt counts under `confirm`. */
function byReceipt(state: State, operation: Operation, receipt: Receipt | undefined, confirm: Mandate["confirm"]): boolean {
  if (receipt?.verified !== true || (confirm === "finalized" && receipt.finalized !== true)) return false;
  const txHash = receipt.transactionHash ? { txHash: receipt.transactionHash } : {};
  if (receipt.success === true) close(state, operation, "bought", txHash);
  // A block that is not final can still vanish, and the signed operation would then run later.
  else close(state, operation, "reverted", { ...txHash, ...(receipt.finalized === true ? {} : { refundPending: true }) });
  return true;
}

export class Executor {
  readonly journal: Journal;
  /** One swap at a time in this process, taken before the first wait. */
  private running: { key: string; params: string } | undefined;
  private migrationFailed = false;
  private readonly backoff = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly options: ExecutorOptions) {
    this.journal = new Journal(options.stateDir, () => options.guard.assertOwned());
    this.now = options.now ?? Date.now;
  }

  async start(): Promise<void> {
    const { guard, stateDir, mandateDir } = this.options;
    if (!guard.spendEnabled()) return;
    try {
      await migrate(stateDir, mandateDir, () => guard.assertOwned(), this.now());
    } catch {
      this.migrationFailed = true;
      console.error("The DCA journal could not be moved. The executor does not swap until a restart that can move it.");
    }
  }

  async status(name: string) {
    const { guard, vault, config, mandateDir } = this.options;
    const [loaded, state, policy] = await Promise.all([loadMandate(mandateDir, name), this.journal.read().catch(() => undefined), loadPolicy(config)]);
    const mode = toolMode(policy, "commit");
    const mandate = loaded.status === "ok" ? loaded.mandate : undefined;
    const { params, ...fields } = mandate ?? {};
    const head = {
      name, status: loaded.status, ...(loaded.status === "ok" ? { revision: loaded.revision, mandate: fields } : {}),
      ...(params ? { params } : {}), mode, spendEnabled: guard.spendEnabled(),
    };
    if (!state) return { ...head, error: this.migrationFailed ? "migration_failed" : "state_unreadable", paused: [] as string[] };
    const now = this.now();
    const control = state.mandates[name];
    const account = mandate ? state.accounts[mandate.id] : undefined;
    const spent = BigInt(account?.spent ?? 0);
    const own = state.operations.filter(item => item.name === name);
    const recent = new Set(own.slice(-LISTED));
    const blocking = state.operations.find(unclosed);
    const retryAfter = this.backoff.get(name);
    const paused = [
      ...(control?.paused.client === undefined ? [] : ["client"]),
      ...(control?.paused.failures === undefined ? [] : ["failures"]),
      ...(mandate?.enabled === false ? ["mandate"] : []),
      ...(mandate && blockedBy({ ...mandate, enabled: true }, now) === "expired" ? ["expired"] : []),
      ...(own.some(item => item.state === "unknown") ? ["unknown"] : []),
    ];
    return {
      ...head, paused,
      ...(control?.paused.reason ? { pauseReason: control.paused.reason } : {}),
      spent: String(spent), reserved: String(mandate ? committed(state, mandate.id) - spent : 0n),
      paperSpent: account?.paper ?? "0", guaranteedOut: account?.guaranteedOut ?? "0", buys: account?.buys ?? 0,
      failures: control?.failures ?? 0,
      ...(account?.nextEligibleAt ? { nextEligibleAt: iso(account.nextEligibleAt) } : {}),
      ...(retryAfter && retryAfter > now ? { retryAfter: iso(retryAfter) } : {}),
      ...(blocking ? { blockedBy: { mandate: blocking.name, requestId: blocking.requestId, state: blocking.state } } : {}),
      operations: own.filter(item => recent.has(item) || unclosed(item) || item.refundPending === true).map(view),
      ...(state.safe ? { safe: state.safe, balances: await this.balances(state.safe, mandate) } : {}),
    };
  }

  /** Takes nothing and writes nothing. */
  async quote(name: string, amountIn: string) {
    const loaded = await loadMandate(this.options.mandateDir, name);
    if (loaded.status !== "ok") throw denial(loaded.status === "off" ? "mandate_off" : "mandate_invalid", "There is no usable mandate.");
    const { expectedOut, minimumOut, feeTier, quoteBlock } = await this.plan(loaded.mandate, amountIn);
    return { expectedOut, minimumOut, feeTier, quoteBlock, meetsRate: meetsRate(loaded.mandate, BigInt(amountIn), BigInt(minimumOut)) };
  }

  /** `tools` is the tool list of the server, for the policy. */
  async swap(name: string, request: SwapRequest, tools: string[]): Promise<SwapResult> {
    const key = keyOf(name, request.requestId);
    const params = paramsOf(request.expectedRevision, request);
    if (this.running) {
      if (this.running.key !== key) return refused(new Refused("busy"));
      return this.running.params === params ? { status: "in_progress" } : refused(new Refused("request_mismatch"));
    }
    this.running = { key, params };
    try {
      return await this.run(name, request, tools);
    } catch (error) {
      if (error instanceof Refused) return refused(error);
      throw error;
    } finally {
      this.running = undefined;
    }
  }

  private async run(name: string, request: SwapRequest, tools: string[]): Promise<SwapResult> {
    const { mandateDir, config, guard } = this.options;
    const state = await this.journal.read().catch(() => { throw new Refused("state_unreadable"); });
    const known = find(state, name, request.requestId);
    if (known) {
      if (paramsOf(known.revision, known) !== paramsOf(request.expectedRevision, request)) throw new Refused("request_mismatch");
      return { status: "operation", operation: view(known) };
    }
    if (!guard.spendEnabled()) throw new Refused("spend_lock");
    const loaded = await loadMandate(mandateDir, name);
    const mode = toolMode(await loadPolicy(config), "commit");
    const mandate = this.admit(state, name, loaded, request, mode);
    const quoted = await this.plan(mandate, request.amountIn, request.minOut).catch(() => { throw new Refused("quote_failed"); });
    const base = (): Omit<Operation, "state"> => ({
      requestId: request.requestId, name, mandateId: mandate.id, revision: request.expectedRevision, mode, amountIn: request.amountIn,
      ...(request.minOut === undefined ? {} : { minOut: request.minOut }),
      ...(request.notAfter === undefined ? {} : { notAfter: request.notAfter }),
      at: this.now(),
    });
    const price = this.priceCode(mandate, request, quoted);
    if (price) {
      // Recorded before the answer, without a slot: a lost answer is repeated, not retried.
      const operation = await this.journal.change(next => {
        const item: Operation = { ...base(), state: "price_refused", code: price };
        next.operations.push(item);
        return item;
      });
      this.backoff.set(name, this.now() + BACKOFF_MS);
      return { status: "operation", operation: view(operation) };
    }
    // The record, the slot and the reservation are one change.
    await this.journal.change(next => {
      this.admit(next, name, loaded, request, mode);
      const account = accountOf(next, mandate.id);
      next.operations.push({ ...base(), state: "preparing", slotBefore: account.nextEligibleAt, intervalMinutes: mandate.min_interval_minutes });
      account.nextEligibleAt = this.now() + mandate.min_interval_minutes * 60_000;
    });
    return { status: "operation", operation: view(await this.execute(name, request, mandate, tools)) };
  }

  /** The refusals that write nothing, so the id and the slot stay free. */
  private admit(state: State, name: string, loaded: Loaded, request: SwapRequest, mode: Mode): Mandate {
    if (loaded.status !== "ok") throw new Refused(loaded.status === "off" ? "mandate_off" : "mandate_invalid");
    const { mandate, revision } = loaded;
    const now = this.now();
    const blocked = blockedBy(mandate, now);
    if (blocked) throw new Refused(blocked);
    if (revision !== request.expectedRevision) throw new Refused("revision_changed");
    if (isPaused(state, name)) throw new Refused("paused");
    if (passed(request.notAfter, now)) throw new Refused("not_after");
    if (state.operations.some(unclosed)) throw new Refused("open_operation");
    const account = state.accounts[mandate.id];
    if (now < (account?.nextEligibleAt ?? 0)) throw new Refused("too_early");
    const wait = this.backoff.get(name);
    if (wait !== undefined && now < wait) throw new Refused("backoff", wait);
    if (BigInt(request.amountIn) > BigInt(mandate.max_amount)) throw new Refused("amount_above_mandate");
    const used = mode === "paper" ? BigInt(account?.paper ?? 0) : committed(state, mandate.id);
    if (used + BigInt(request.amountIn) > BigInt(mandate.total_budget)) throw new Refused("budget");
    return mandate;
  }

  private async plan(mandate: Mandate, amountIn: string, minOut?: string): Promise<SwapPlan> {
    const { vault, config } = this.options;
    const ceiling = (await loadPolicy(config))?.mcp.evm.swaps?.max_slippage_bps ?? DEFAULT_SLIPPAGE_BPS;
    return vault.planSwap({ tokenIn: mandate.token_in, tokenOut: mandate.token_out, amountIn, minOut }, Math.min(DEFAULT_SLIPPAGE_BPS, ceiling));
  }

  private priceCode(mandate: Mandate, { amountIn, minOut }: SwapRequest, { expectedOut, minimumOut }: { expectedOut: string; minimumOut: string }): string | undefined {
    if (minOut !== undefined && BigInt(expectedOut) < BigInt(minOut)) return "min_out_above_quote";
    return meetsRate(mandate, BigInt(amountIn), BigInt(minimumOut)) ? undefined : "rate_below_mandate";
  }

  /** Closes an operation that was refused before anything could be signed. */
  private refuse(name: string, requestId: string, code: string, reason?: string): Promise<Operation> {
    const price = PRICE_CODES.includes(code);
    if (price) this.backoff.set(name, this.now() + BACKOFF_MS);
    return this.journal.change(state => {
      const operation = operationOf(state, name, requestId);
      close(state, operation, price ? "price_refused" : "refused", { code, ...(reason === undefined ? {} : { reason }) });
      return operation;
    });
  }

  private end(name: string, requestId: string, outcome: "paper" | "not_bought", patch: Partial<Operation>): Promise<Operation> {
    return this.journal.change(state => {
      const operation = operationOf(state, name, requestId);
      close(state, operation, outcome, patch);
      return operation;
    });
  }

  private async execute(name: string, request: SwapRequest, mandate: Mandate, tools: string[]): Promise<Operation> {
    const { guard, vault, mandateDir } = this.options;
    const { requestId, amountIn, minOut } = request;
    let prepared: Prepared;
    try {
      const args = { tokenIn: mandate.token_in, tokenOut: mandate.token_out, amountIn };
      const result = await guard.run({ tool: "prepare_swap", kind: "write", args, tools, ...(minOut === undefined ? {} : { minOut }) },
        ({ plan }) => vault.prepareSwap(plan!, "executor"));
      if (isPaper(result)) return await this.end(name, requestId, "paper", { mode: "paper" });
      prepared = result as Prepared;
    } catch (error) {
      return this.refuse(name, requestId, codeOf(error, "prepare_failed"), reasonOf(error));
    }

    const { accAbstOpK1, userOpHash, expectedOut, minimumOut } = prepared;
    const { paymentHash, feeSat, safe } = vault.peek(accAbstOpK1);
    const loaded = await loadMandate(mandateDir, name);
    const price = this.priceCode(mandate, request, prepared);
    // Without this record the operation is not signed.
    const code = await this.journal.change(state => {
      state.safe = safe;
      const operation = operationOf(state, name, requestId);
      const why = price ?? veto(state, loaded, operation, minimumOut, this.now());
      if (!why) Object.assign(operation, { state: "open", userOpHash, paymentHash, feeSat, expectedOut, minimumOut });
      return why;
    });
    return code ? this.refuse(name, requestId, code) : this.commit(name, requestId, mandate, accAbstOpK1, tools);
  }

  private async commit(name: string, requestId: string, mandate: Mandate, k1: string, tools: string[]): Promise<Operation> {
    const { vault, guard, mandateDir, config, waitMs = WAIT_MS } = this.options;
    let vetoed: PolicyDenied | undefined;
    const recheck = async () => {
      const [loaded, state, policy] = await Promise.all([loadMandate(mandateDir, name), this.journal.read(), loadPolicy(config)]);
      const operation = operationOf(state, name, requestId);
      // The guard signs only outside paper, so a paper operation here means that the policy changed.
      const code = operation.mode === "paper" || toolMode(policy, "commit") === "paper" ? "mode_changed"
        : veto(state, loaded, operation, operation.minimumOut!, this.now());
      if (code) throw denial(code, "The rules changed during the swap.");
    };
    const note = (patch: Partial<Operation>) => this.journal.change(state => Object.assign(operationOf(state, name, requestId), patch));

    let result: unknown;
    try {
      result = await guard.run({ tool: "commit", kind: "spend", args: { accAbstOpK1: k1, waitMs }, tools, owner: "executor" },
        async ({ decisionId, authorize, owned }) => {
          await note({ decisionId });
          return vault.commit(k1, waitMs, {
            decisionId, owner: "executor", owned,
            authorize: async () => {
              try { await authorize(); await recheck(); } catch (error) {
                // After the signature the vault rewords the error, so keep the refusal.
                if (error instanceof PolicyDenied) vetoed = error;
                throw error;
              }
            },
            // In one change with the pause: whichever is stored first wins.
            beforePayment: async () => {
              await this.journal.change(state => {
                const operation = operationOf(state, name, requestId);
                const code = isPaused(state, name) ? "paused" : passed(operation.notAfter, this.now()) ? "not_after" : undefined;
                if (code) throw vetoed = denial(code, "The rules changed during the swap.");
                operation.paymentStarted = true;
              });
            },
          });
        });
    } catch (error) {
      const code = vetoed?.code ?? codeOf(error, "commit_failed");
      const reason = vetoed?.reason ?? reasonOf(error);
      let signed = true;
      try { signed = vault.peek(k1).signed; } catch { /* Gone: assume that it was signed. */ }
      return signed ? note({ code, reason }) : this.refuse(name, requestId, code, reason);
    }
    if (isPaper(result)) return this.end(name, requestId, "paper", { mode: "paper" });
    const outcome = result as Receipt & { status?: string };
    if (outcome.status === "payment_failed") return this.end(name, requestId, "not_bought", { code: "payment_failed" });
    return this.journal.change(state => {
      const operation = operationOf(state, name, requestId);
      if (outcome.status === "committed") byReceipt(state, operation, outcome, mandate.confirm);
      return operation;
    });
  }

  /** Looks up every operation of the mandate that is not settled. Nothing is signed or paid here. */
  async sync(name: string, tools: string[]): Promise<{ settled: OperationView[] }> {
    this.requireLock();
    const { operations } = await this.read();
    const settled: OperationView[] = [];
    for (const operation of operations) {
      if (operation.name !== name || this.running?.key === keyOf(name, operation.requestId)) continue;
      if (operation.state !== "preparing" && operation.state !== "open" && !operation.refundPending) continue;
      const changed = await this.settle(operation, tools);
      if (changed) settled.push(view(changed));
    }
    return { settled };
  }

  /** The operation as it was seen, or nothing if it has moved on. */
  private unmoved(state: State, seen: Operation): Operation | undefined {
    if (this.running?.key === keyOf(seen.name, seen.requestId)) return undefined;
    const operation = operationOf(state, seen.name, seen.requestId);
    return operation.state === seen.state && operation.refundPending === seen.refundPending ? operation : undefined;
  }

  private change(seen: Operation, edit: (state: State, operation: Operation) => void): Promise<Operation | undefined> {
    return this.journal.change(state => {
      const operation = this.unmoved(state, seen);
      if (operation) edit(state, operation);
      return operation;
    });
  }

  private async settle(seen: Operation, tools: string[]): Promise<Operation | undefined> {
    // Without the record of "open" nothing was signed.
    if (seen.state === "preparing") return this.change(seen, (state, operation) => close(state, operation, "aborted"));
    // A crash left it: nothing was signed, and it does not count.
    if (seen.state === "open" && seen.mode === "paper") return this.change(seen, (state, operation) => { operation.state = "paper"; });
    const { phoenixd, mandateDir } = this.options;
    const [receipt, fee, loaded] = await Promise.all([
      this.receipt(tools, seen.userOpHash!),
      phoenixd.getOutgoingByHash(seen.paymentHash!).then(found => found.status, () => undefined),
      loadMandate(mandateDir, seen.name),
    ]);
    const confirm = loaded.status === "ok" && loaded.mandate.id === seen.mandateId ? loaded.mandate.confirm : "finalized";
    const age = this.now() - seen.at;
    const final = receipt?.verified === true && receipt.finalized === true;
    const unpaid = fee === "none" && !seen.paymentStarted && !receipt && age >= NEVER_PAID_MS;
    if (seen.state !== "open") {
      if (!final) return undefined;
      return this.change(seen, (state, operation) => {
        if (receipt.success === true) close(state, operation, "bought", receipt.transactionHash ? { txHash: receipt.transactionHash } : {});
        else delete operation.refundPending;
      });
    }
    if (!(receipt?.verified === true && (confirm === "verified" || final)) && fee !== "failed" && !unpaid && age < DAY_MS) return undefined;
    return this.change(seen, (state, operation) => {
      if (byReceipt(state, operation, receipt, confirm)) return;
      if (fee === "failed") close(state, operation, "not_bought", { code: "payment_failed" });
      else if (unpaid) close(state, operation, "not_bought", { code: "never_paid" });
      else close(state, operation, "unknown", { code: "unsettled" });
    });
  }

  private async receipt(tools: string[], userOpHash: string): Promise<Receipt | undefined> {
    const { guard, vault } = this.options;
    try {
      const result = await guard.run({ tool: "get_receipts", kind: "write", args: { userOpHash }, tools },
        () => vault.receipts({ userOpHash }));
      return (result as { receipts?: Receipt[] }).receipts?.[0];
    } catch {
      return undefined;
    }
  }

  async pause(name: string): Promise<{ paused: true; note: string }> {
    await this.write(state => { controlOf(state, name).paused.client ??= this.now(); });
    return { paused: true, note: PAUSE_NOTE };
  }

  /** Lifts the pause of the client; `full` also the one after failures. The others are not lifted here. */
  async resume(name: string, full: boolean) {
    await this.write(state => {
      const control = controlOf(state, name);
      delete control.paused.client;
      delete control.paused.reason;
      if (full && control.paused.failures !== undefined) {
        delete control.paused.failures;
        control.failures = 0;
      }
    });
    return this.status(name);
  }

  private requireLock(): void {
    if (!this.options.guard.spendEnabled()) throw denial("spend_lock", REASONS.spend_lock);
  }

  private read(): Promise<State> {
    return this.journal.read().catch(() => { throw denial("state_unreadable", REASONS.state_unreadable); });
  }

  private async write(edit: (state: State) => void): Promise<void> {
    this.requireLock();
    await this.read();
    await this.journal.change(edit);
  }

  private async balances(safe: string, mandate: Omit<Mandate, "params"> | undefined) {
    const tokens = mandate ? [mandate.token_in, mandate.token_out] : [];
    try {
      const read = await this.options.vault.holdingsOf(safe, tokens);
      const rows = tokens.map((address, index) => {
        const { balance } = read.tokens[index]!;
        return { address, ...(balance === undefined ? { unavailable: "balance_unavailable" } : { balance: String(balance) }) };
      });
      return { safe, block: read.block, time: new Date(read.time * 1000).toISOString(), eth: String(read.native),
        ...(rows.length ? { token_in: rows[0], token_out: rows[1] } : {}) };
    } catch (error) {
      return { safe, unavailable: error instanceof VaultError ? error.message : "The balances could not be read." };
    }
  }
}
