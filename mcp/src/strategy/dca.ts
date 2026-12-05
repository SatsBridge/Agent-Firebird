// The DCA: one purchase of a fixed amount per interval, inside the mandate.
// One object per process. A purchase goes through the guard like one by hand,
// and a tick that is not settled blocks the next one; it is never signed again.
import { loadPolicy, toolMode, type Mode, type Policy } from "../policy/engine.js";
import { PolicyDenied, type Guard, type PaperResult } from "../policy/guard.js";
import type { PhoenixdClient } from "../phoenixd/client.js";
import type { VaultClient } from "../vault/client.js";
import { VaultError } from "../vault/lnurl.js";
import { capsOf, deadlineClosed, estimate, goalReached, type Sizing } from "./goal.js";
import { close, committed, Journal, heldReverts, mandateOf, ratePaused, refusedByPrice, type Account, type Held, type State, type Tick } from "./journal.js";
import { blockedBy, loadMandate, meetsRate, planError, planSchema, type Goal, type Loaded, type Mandate, type Plan } from "./mandate.js";
import type { Assume } from "./outlook.js";
import { buildReport, tickView, type Report } from "./report.js";

const DAY_MS = 86_400_000;
// The backend forgets an unpaid operation after 31 minutes.
const NEVER_PAID_MS = 35 * 60_000;
const WAIT_MS = 30_000;
const PAUSE_NOTE = "Paused. A payment that has already started is not cancelled.";

export type Skip = "busy" | "state_unreadable" | "spend_lock" | "off" | "mandate_invalid" | "disabled" | "expired"
  | "no_plan" | "plan_outside_mandate" | "paused" | "open_tick" | "too_early" | "budget" | "goal_reached" | "goal_held" | "deadline";
type TickView = ReturnType<typeof tickView>;
export type TickResult =
  | { status: "skipped"; reason: Skip; settled: TickView[] }
  | { status: "done"; tick: TickView; settled: TickView[] };

export type DcaOptions = {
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
/** What one tick buys. It is chosen once and not computed again. */
type Purchase = { plan: Plan; mandate: Mandate; mode: Mode; amountIn: string; intervalMinutes: number; sizing?: Sizing };

const refuse = (code: string, reason: string) => new PolicyDenied(code, "strategy", reason);
const isPaper = (result: unknown): result is PaperResult => (result as Partial<PaperResult> | undefined)?.paper === true;
const reasonOf = (error: unknown) => error instanceof PolicyDenied ? error.reason
  : error instanceof VaultError ? error.message : "Request failed.";
const codeOf = (error: unknown, other: string) => error instanceof PolicyDenied ? error.code : other;
const openTick = (state: State) => state.ticks.some(tick => tick.outcome === "open" || tick.outcome === "unknown");
const used = (state: State, id: string, mode: Mode) => mode === "paper" ? BigInt(state.mandates[id]?.paper ?? 0) : committed(state, id);

/** The tick that was seen. Every change may cut old ticks, so no position is kept across changes. */
function sameTick(state: State, seen: Tick): Tick {
  const tick = state.ticks.find(item => item.at === seen.at && item.userOpHash === seen.userOpHash && item.outcome === seen.outcome);
  if (!tick) throw new Error("The tick is gone from the journal.");
  return tick;
}

function tickOf(state: State, userOpHash: string): Tick {
  const tick = state.ticks.findLast(item => item.userOpHash === userOpHash);
  if (!tick) throw new Error("The tick is gone from the journal.");
  return tick;
}

/** Why the mandate of now does not allow a purchase that was started under `before`. */
function veto(state: State, loaded: Loaded, { plan, mandate: before, amountIn, intervalMinutes }: Purchase, minimumOut: string, now: number): string | undefined {
  if (state.paused.agent !== undefined || state.paused.failures !== undefined) return "paused";
  if (loaded.status !== "ok") return loaded.status === "off" ? "off" : "mandate_invalid";
  const { mandate } = loaded;
  const blocked = blockedBy(mandate, now);
  if (blocked) return blocked;
  if (mandate.id !== before.id || mandate.token_in !== before.token_in || mandate.token_out !== before.token_out) return "mandate_changed";
  if (JSON.stringify(state.plan) !== JSON.stringify(plan)) return "plan_changed";
  if (planError(plan, mandate)) return "plan_outside_mandate";
  if (JSON.stringify(mandate.goal) !== JSON.stringify(before.goal)) return "goal_changed";
  if (mandate.goal && deadlineClosed(mandate.goal, now)) return "deadline";
  if (BigInt(amountIn) > BigInt(mandate.max_amount)) return "amount_above_mandate";
  if (intervalMinutes < mandate.min_interval_minutes) return "interval_below_mandate";
  return meetsRate(mandate, BigInt(amountIn), BigInt(minimumOut)) ? undefined : "rate_below_mandate";
}

/** Settles a tick by its receipt, if that receipt counts under `confirm`. */
function byReceipt(state: State, tick: Tick, receipt: Receipt | undefined, confirm: Mandate["confirm"]): boolean {
  if (receipt?.verified !== true || (confirm === "finalized" && receipt.finalized !== true)) return false;
  const txHash = receipt.transactionHash ? { txHash: receipt.transactionHash } : {};
  if (receipt.success === true) close(state, tick, "bought", txHash);
  // A block that is not final can still vanish, and the signed operation would then run later.
  else close(state, tick, "reverted", { ...txHash, ...(receipt.finalized === true ? {} : { refundPending: true }) });
  return true;
}

export class Dca {
  readonly journal: Journal;
  private running = false;
  private readonly now: () => number;

  constructor(private readonly options: DcaOptions) {
    this.journal = new Journal(`${options.stateDir}/dca.json`, () => options.guard.assertOwned());
    this.now = options.now ?? Date.now;
  }

  /** `tools` is the tool list of the server, for the policy. */
  async tick(tools: string[]): Promise<TickResult> {
    if (this.running) return skipped("busy");
    this.running = true;
    try {
      return await this.runTick(tools);
    } finally {
      this.running = false;
    }
  }

  private async runTick(tools: string[]): Promise<TickResult> {
    const state = await this.journal.read().catch(() => undefined);
    if (!state) return skipped("state_unreadable");
    if (!this.options.guard.spendEnabled()) return skipped("spend_lock");
    await this.journal.change(next => { next.lastTickAt = this.now(); });
    const settled = await this.reconcile(tools);
    const ready = await this.ready();
    if (typeof ready === "string") return skipped(ready, settled);
    const tick = await this.buy(tools, ready);
    return { status: "done", tick: tickView(tick), settled };
  }

  /** The reason to skip, or the purchase of this slot. */
  private async ready(): Promise<Skip | Purchase> {
    const loaded = await loadMandate(this.options.mandateDir);
    if (loaded.status !== "ok") return loaded.status === "off" ? "off" : "mandate_invalid";
    const { mandate } = loaded;
    const blocked = blockedBy(mandate, this.now());
    if (blocked) return blocked;
    const state = await this.journal.read();
    const { plan } = state;
    if (!plan) return "no_plan";
    if (planError(plan, mandate)) return "plan_outside_mandate";
    if (state.paused.agent !== undefined || state.paused.failures !== undefined || ratePaused(state, mandate)) return "paused";
    if (openTick(state)) return "open_tick";
    const policy = await loadPolicy(this.options.config);
    const mode = toolMode(policy, "commit");
    const { goal } = mandate;
    const account = state.mandates[mandate.id];
    if (goal && goalReached(goal, account, mode)) return "goal_reached";
    if (goal && deadlineClosed(goal, this.now())) return "deadline";
    if (this.now() < (account?.nextEligibleAt ?? 0)) return "too_early";
    const left = BigInt(plan.budget) - used(state, mandate.id, mode);
    if (!goal) {
      return left < BigInt(plan.amountIn) ? "budget" : { plan, mandate, mode, amountIn: plan.amountIn, intervalMinutes: plan.intervalMinutes };
    }
    if (left <= 0n) return "budget";
    const purchase = sized({ mandate: { ...mandate, goal }, plan, account, mode, policy, now: this.now(), left, held: heldReverts(state.ticks, mandate.id) });
    // Nothing to buy while reverts that are not final cover the rest of the goal.
    return purchase.amountIn === "0" ? "goal_held" : purchase;
  }

  private async commitMode(): Promise<Mode> {
    return toolMode(await loadPolicy(this.options.config), "commit");
  }

  private async buy(tools: string[], purchase: Purchase): Promise<Tick> {
    const { vault, guard, mandateDir } = this.options;
    const { plan, mandate } = purchase;
    const { amountIn, intervalMinutes, sizing } = purchase;
    const chosen = sizing === undefined ? {} : { baseAmount: plan.amountIn, intervalMinutes, sizing };
    const base = () => ({ at: this.now(), mandateId: mandate.id, mode: purchase.mode, amountIn, ...chosen });
    const record = (tick: Omit<Tick, "at" | "mandateId" | "mode" | "amountIn">) => this.journal.change(state => {
      const next: Tick = { ...base(), ...tick };
      state.ticks.push(next);
      return next;
    });
    // The slot is taken before anything is asked: a refusal does not give it back.
    await this.journal.change(state => { mandateOf(state, mandate.id).nextEligibleAt = this.now() + intervalMinutes * 60_000; });
    const paper = () => this.journal.change(state => {
      const next: Tick = { ...base(), mode: "paper", outcome: "open" };
      state.ticks.push(next);
      close(state, next, "paper");
      return next;
    });

    let prepared: Prepared;
    try {
      const request = { tokenIn: mandate.token_in, tokenOut: mandate.token_out, amountIn };
      const result = await guard.run({ tool: "prepare_swap", kind: "write", args: request, tools },
        ({ plan: swap }) => vault.prepareSwap(swap!, "strategy"));
      if (isPaper(result)) return await paper();
      prepared = result as Prepared;
    } catch (error) {
      const code = codeOf(error, "prepare_failed");
      await this.journal.change(state => refusedByPrice(state, mandate, code, this.now()));
      return record({ outcome: "refused", code, reason: reasonOf(error) });
    }

    const { accAbstOpK1, userOpHash, expectedOut, minimumOut } = prepared;
    const { paymentHash, feeSat, safe } = vault.peek(accAbstOpK1);
    const operation = { userOpHash, paymentHash, feeSat, expectedOut, minimumOut };
    const loaded = await loadMandate(mandateDir);
    // The reservation and the last look at the rules are one change.
    const reserved = await this.journal.change(state => {
      state.safe = safe;
      const code = veto(state, loaded, purchase, minimumOut, this.now())
        ?? (used(state, mandate.id, purchase.mode) + BigInt(amountIn) > BigInt(plan.budget) ? "budget" : undefined);
      const next: Tick = { ...base(), ...operation, ...(code ? { outcome: "refused", code } : { outcome: "open" }) };
      state.ticks.push(next);
      // Only a purchase that passed both floors ends a series of refusals by price.
      if (!code) delete state.price;
      else if (loaded.status === "ok") refusedByPrice(state, loaded.mandate, code, this.now());
      return next;
    });
    return reserved.outcome === "open" ? this.commit(tools, purchase, accAbstOpK1, reserved) : reserved;
  }

  private async commit(tools: string[], purchase: Purchase, k1: string, { userOpHash, minimumOut }: Tick): Promise<Tick> {
    const { vault, guard, mandateDir, waitMs = WAIT_MS } = this.options;
    const { plan, mandate } = purchase;
    let vetoed: PolicyDenied | undefined;
    const recheck = async () => {
      const [loaded, state, mode] = await Promise.all([loadMandate(mandateDir), this.journal.read(), this.commitMode()]);
      const tick = tickOf(state, userOpHash!);
      // The guard signs only outside paper, so a paper tick here means that the policy changed.
      const code = tick.mode === "paper" || mode === "paper" ? "mode_changed"
        : veto(state, loaded, purchase, minimumOut!, this.now())
          ?? (committed(state, mandate.id) > BigInt(plan.budget) ? "budget" : undefined);
      if (code) throw refuse(code, "The rules changed during the tick.");
    };
    const note = (patch: Partial<Tick>) => this.journal.change(state => Object.assign(tickOf(state, userOpHash!), patch));
    const end = (outcome: "refused" | "paper" | "not_bought", patch: Partial<Tick>) => this.journal.change(state => {
      const tick = tickOf(state, userOpHash!);
      close(state, tick, outcome, patch);
      return tick;
    });

    let result: unknown;
    try {
      result = await guard.run({ tool: "commit", kind: "spend", args: { accAbstOpK1: k1, waitMs }, tools, owner: "strategy" },
        async ({ decisionId, authorize, owned }) => {
          await note({ decisionId });
          return vault.commit(k1, waitMs, {
            decisionId, owner: "strategy", owned,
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
                const code = state.paused.agent !== undefined || state.paused.failures !== undefined ? "paused"
                  : mandate.goal && deadlineClosed(mandate.goal, this.now()) ? "deadline" : undefined;
                if (code) throw vetoed = refuse(code, "The rules changed during the tick.");
                tickOf(state, userOpHash!).paymentStarted = true;
              });
            },
          });
        });
    } catch (error) {
      const why = { code: vetoed?.code ?? codeOf(error, "commit_failed"), reason: vetoed?.reason ?? reasonOf(error) };
      let signed = true;
      try { signed = vault.peek(k1).signed; } catch { /* Gone: assume that it was signed. */ }
      return signed ? note(why) : end("refused", why);
    }
    if (isPaper(result)) return end("paper", { mode: "paper" });
    const outcome = result as Receipt & { status?: string };
    if (outcome.status === "payment_failed") return end("not_bought", { code: "payment_failed" });
    return this.journal.change(state => {
      const tick = tickOf(state, userOpHash!);
      if (outcome.status === "committed") byReceipt(state, tick, outcome, mandate.confirm);
      return tick;
    });
  }

  /** Looks up every tick that is not settled. Nothing is signed or paid here. */
  private async reconcile(tools: string[]): Promise<TickView[]> {
    const { ticks } = await this.journal.read();
    const settled: TickView[] = [];
    for (const tick of ticks) {
      if (tick.outcome !== "open" && !tick.refundPending) continue;
      const changed = await this.settle(tools, tick);
      if (changed) settled.push(tickView(changed));
    }
    return settled;
  }

  private async settle(tools: string[], seen: Tick): Promise<Tick | undefined> {
    if (seen.outcome === "open" && seen.mode === "paper") {
      // A crash left it: nothing was signed, and it does not count.
      return this.journal.change(state => Object.assign(sameTick(state, seen), { outcome: "paper" }));
    }
    const { phoenixd, mandateDir } = this.options;
    const [receipt, fee, loaded] = await Promise.all([
      this.receipt(tools, seen.userOpHash!),
      phoenixd.getOutgoingByHash(seen.paymentHash!).then(found => found.status, () => undefined),
      loadMandate(mandateDir),
    ]);
    const confirm = loaded.status === "ok" && loaded.mandate.id === seen.mandateId ? loaded.mandate.confirm : "finalized";
    const age = this.now() - seen.at;
    const final = receipt?.verified === true && receipt.finalized === true;
    const unpaid = fee === "none" && !seen.paymentStarted && !receipt && age >= NEVER_PAID_MS;
    if (seen.outcome !== "open" && !final) return undefined;
    if (seen.outcome === "open" && !(receipt?.verified === true && (confirm === "verified" || final))
      && fee !== "failed" && !unpaid && age < DAY_MS) return undefined;
    const closed = await this.journal.change(state => {
      const tick = sameTick(state, seen);
      if (tick.outcome !== "open") {
        if (receipt!.success === true) close(state, tick, "bought", receipt!.transactionHash ? { txHash: receipt!.transactionHash } : {});
        else delete tick.refundPending;
      } else if (!byReceipt(state, tick, receipt, confirm)) {
        if (fee === "failed") close(state, tick, "not_bought", { code: "payment_failed" });
        else if (unpaid) close(state, tick, "not_bought", { code: "never_paid" });
        else close(state, tick, "unknown", { code: "unsettled" });
      }
      return tick;
    });
    return closed;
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

  /** Makes or replaces the plan. It moves neither the next slot nor what was spent. */
  async set(request: Plan): Promise<Report> {
    const plan = planSchema.parse(request);
    this.requireIdle();
    const loaded = await loadMandate(this.options.mandateDir);
    if (loaded.status !== "ok") throw refuse(`mandate_${loaded.status}`, "There is no usable mandate, so there is nothing to plan.");
    const outside = planError(plan, loaded.mandate);
    if (outside) throw refuse(outside, "The plan is outside the mandate. Only the operator widens it.");
    await this.write(state => {
      this.requireIdle();
      if (openTick(state)) throw refuse("open_tick", "A tick is not settled yet.");
      state.plan = plan;
    });
    return this.report();
  }

  async pause(): Promise<{ paused: true; note: string }> {
    await this.write(state => { state.paused.agent ??= this.now(); });
    return { paused: true, note: PAUSE_NOTE };
  }

  /** Lifts the pause of the agent and the one after failures. The others are not its to lift. */
  async resume(): Promise<Report> {
    await this.write(state => {
      if (state.paused.failures !== undefined) state.failures = 0;
      state.paused = {};
      delete state.price;
    });
    return this.report();
  }

  /** `assume` asks "what if" about the goal; it changes nothing. */
  async report(assume?: Assume): Promise<Report> {
    const { guard, vault, config, mandateDir } = this.options;
    const [loaded, state, policy] = await Promise.all([loadMandate(mandateDir), this.journal.read().catch(() => undefined), loadPolicy(config)]);
    return buildReport({ loaded, state, mode: toolMode(policy, "commit"), spendEnabled: guard.spendEnabled(), now: this.now(), vault,
      policy, limits: () => guard.describe(), ...(assume ? { assume } : {}) });
  }

  private requireIdle(): void {
    if (this.running) throw refuse("tick_in_progress", "A tick is running. Try again when it ends.");
  }

  private async write(edit: (state: State) => void): Promise<void> {
    if (!this.options.guard.spendEnabled()) throw refuse("spend_lock", "another process holds the spend lock, so this one cannot change the strategy");
    if (!await this.journal.read().catch(() => undefined)) throw refuse("state_unreadable", "The strategy journal cannot be read.");
    await this.journal.change(edit);
  }
}

type Sized = { mandate: Mandate & { goal: Goal }; plan: Plan; account: Account | undefined; mode: Mode; policy: Policy | undefined; now: number; left: bigint; held: Held };

/** The purchase of this slot under a goal. */
function sized({ mandate, plan, account, mode, policy, now, left, held }: Sized): Purchase {
  const { pace } = estimate({ mandate, plan, account, mode, now, firstAt: now, caps: capsOf(policy, mandate.token_in), budgetLeft: left, held });
  return { plan, mandate, mode, amountIn: String(pace.amountIn), intervalMinutes: pace.intervalMinutes, sizing: pace.sizing };
}

const skipped = (reason: Skip, settled: TickView[] = []): TickResult => ({ status: "skipped", reason, settled });
