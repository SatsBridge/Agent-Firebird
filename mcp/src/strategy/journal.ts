// What the DCA bought, what it reserves and why it is paused. One writer only:
// the holder of the spend lock.
import { createHash } from "node:crypto";
import { z } from "zod";
import { readOptional, writeAtomic, type Owned } from "../policy/ledger.js";
import { planSchema, type Mandate } from "./mandate.js";

const KEPT_TICKS = 200;
const FAILURES_TO_PAUSE = 3;
const REFUSALS_TO_PAUSE = 3;
/** Refusals that say the price is under a floor, of the mandate or of the policy. */
export const PRICE_CODES: readonly string[] = ["rate_below_mandate", "swap_rate_below_floor"];

const units = z.string().regex(/^\d+$/);
const time = z.number().int().nonnegative();
const outcomeSchema = z.enum(["open", "bought", "reverted", "not_bought", "refused", "paper", "unknown"]);
export type Outcome = z.infer<typeof outcomeSchema>;
const tickSchema = z.object({
  at: time, mandateId: z.string(), mode: z.enum(["enforce", "observe", "paper"]), amountIn: units, outcome: outcomeSchema,
  code: z.string().optional(), reason: z.string().optional(), userOpHash: z.string().optional(), paymentHash: z.string().optional(),
  decisionId: z.string().optional(), paymentStarted: z.boolean().optional(), feeSat: z.number().optional(),
  expectedOut: units.optional(), minimumOut: units.optional(), txHash: z.string().optional(), refundPending: z.boolean().optional(),
  // Of a purchase under a goal: the plan's amount, the interval of the slot and why the amount differs.
  baseAmount: units.optional(), intervalMinutes: z.number().int().positive().optional(), sizing: z.string().optional(),
}).strict();
export type Tick = z.infer<typeof tickSchema>;
const accountSchema = z.object({ spent: units, paper: units, buys: time, guaranteedOut: units, nextEligibleAt: time }).strict();
export type Account = z.infer<typeof accountSchema>;
const stateSchema = z.object({
  version: z.literal(1), plan: planSchema.optional(),
  paused: z.object({ agent: time.optional(), failures: time.optional() }).strict(),
  failures: time, lastTickAt: time.optional(), safe: z.string().optional(),
  // Refusals by price in a row, under one mandate.
  price: z.object({ count: time, since: time, mandate: z.string() }).strict().optional(),
  mandates: z.record(z.string(), accountSchema), ticks: z.array(tickSchema),
}).strict();
export type State = z.infer<typeof stateSchema>;

const empty = (): Account => ({ spent: "0", paper: "0", buys: 0, guaranteedOut: "0", nextEligibleAt: 0 });
const add = (a: string, b: string) => String(BigInt(a) + BigInt(b));
const unsettled = (tick: Tick) => tick.outcome === "open" || tick.outcome === "unknown" || tick.refundPending === true;

/** The sums of one mandate id, made on first use. */
export const mandateOf = (state: State, id: string): Account => state.mandates[id] ??= empty();

/** What the budget of a mandate already holds: spent and reserved. */
export function committed(state: State, mandateId: string): bigint {
  return state.ticks.filter(tick => tick.mandateId === mandateId && tick.mode !== "paper" && unsettled(tick))
    .reduce((sum, tick) => sum + BigInt(tick.amountIn), BigInt(state.mandates[mandateId]?.spent ?? 0));
}

export type Held = { amountIn: bigint; minimumOut: bigint };

/** Reverts that are not final: their budget is reserved, and they can still turn into purchases. */
export const heldReverts = (ticks: Tick[], mandateId: string): Held =>
  ticks.filter(tick => tick.mandateId === mandateId && tick.mode !== "paper" && tick.refundPending === true)
    .reduce((sum, tick) => ({ amountIn: sum.amountIn + BigInt(tick.amountIn), minimumOut: sum.minimumOut + BigInt(tick.minimumOut ?? 0) }),
      { amountIn: 0n, minimumOut: 0n });

/** The outcome of a tick. An unknown one closes only by `resolve`; a held revert only turns into a purchase. */
export function close(state: State, tick: Tick, outcome: Exclude<Outcome, "open">, patch: Partial<Tick> = {}): void {
  const late = tick.outcome === "reverted" && tick.refundPending === true && outcome === "bought";
  if (tick.outcome !== "open" && !late) throw new Error("The tick is already closed.");
  Object.assign(tick, patch, { outcome });
  if (late) delete tick.refundPending;
  const account = mandateOf(state, tick.mandateId);
  if (outcome === "paper") account.paper = add(account.paper, tick.amountIn);
  if (outcome === "bought") {
    account.spent = add(account.spent, tick.amountIn);
    account.guaranteedOut = add(account.guaranteedOut, tick.minimumOut ?? "0");
    account.buys++;
    state.failures = 0;
  } else if (outcome === "reverted" || (outcome === "not_bought" && tick.code === "payment_failed")) {
    if (++state.failures >= FAILURES_TO_PAUSE) state.paused.failures ??= tick.at;
  }
}

const fingerprint = (mandate: Mandate) => createHash("sha256").update(JSON.stringify(mandate)).digest("hex");

/** A goal waits for a person after three refusals by price under the same mandate. */
export const ratePaused = (state: State, mandate: Mandate): boolean =>
  !!mandate.goal && (state.price?.count ?? 0) >= REFUSALS_TO_PAUSE && state.price!.mandate === fingerprint(mandate);

/** Counts a refusal by price of a goal; other refusals leave the series as it is. */
export function refusedByPrice(state: State, mandate: Mandate, code: string | undefined, now: number): void {
  if (!mandate.goal || code === undefined || !PRICE_CODES.includes(code)) return;
  const under = fingerprint(mandate);
  const count = state.price?.mandate === under ? state.price.count + 1 : 1;
  state.price = { count, since: count > REFUSALS_TO_PAUSE ? state.price!.since : now, mandate: under };
}

/** The word of a person about an unknown tick. */
export function resolve(state: State, userOpHash: string, verdict: "bought" | "failed"): Tick {
  const tick = state.ticks.find(item => item.userOpHash?.toLowerCase() === userOpHash.toLowerCase());
  if (tick?.outcome !== "unknown") throw new Error("No unknown tick has this userOpHash.");
  tick.outcome = "open";
  close(state, tick, verdict === "bought" ? "bought" : "not_bought", { code: "resolved" });
  return tick;
}

function trim(ticks: Tick[]): Tick[] {
  let surplus = ticks.filter(tick => !unsettled(tick)).length - KEPT_TICKS;
  return surplus > 0 ? ticks.filter(tick => unsettled(tick) || surplus-- <= 0) : ticks;
}

export class Journal {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string, private readonly owned: Owned) {}

  /** Throws for a file that cannot be read in full. */
  async read(): Promise<State> {
    const text = await readOptional(this.file);
    if (text === undefined) return { version: 1, paused: {}, failures: 0, mandates: {}, ticks: [] };
    return stateSchema.parse(JSON.parse(text));
  }

  /** Changes run one by one. Keep the edit short: no network call belongs in it. */
  change<T>(edit: (state: State) => T): Promise<T> {
    const result = this.queue.then(async () => {
      const state = await this.read();
      const value = edit(state);
      state.ticks = trim(state.ticks);
      await writeAtomic(this.file, JSON.stringify(state), this.owned);
      return value;
    });
    this.queue = result.catch(() => {});
    return result;
  }
}
