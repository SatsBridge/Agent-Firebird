// The goal of a DCA: what is left, the slots until the horizon, and the next
// purchase. It reads nothing and writes nothing; it never widens the mandate.
import { getAddress } from "viem";
import type { Mode, Policy } from "../policy/engine.js";
import type { Account, Held } from "./journal.js";
import type { Goal, Mandate, Plan } from "./mandate.js";

const MINUTE = 60_000;
// An assumption of the estimate: how long a block takes to become final.
const FINALITY_MINUTES = 15;

export type Caps = { maxBatch?: bigint; askAbove?: bigint };
export type Sizing = "base" | "goal_remainder" | "catch_up_amount" | "catch_up_interval" | "no_slots" | "budget_remainder" | "progress_unknown";
type CappedBy = "max_amount" | "max_batch" | "ask_above";
export type Pace = { amountIn: bigint; intervalMinutes: number; sizing: Sizing; cappedBy?: CappedBy };
export type Estimate = {
  progress?: bigint; need?: bigint; reached: boolean; late: boolean; horizon: number; stepMinutes: number;
  slots: number; countedSlots: number; reachable?: bigint; shortfall?: bigint; pace: Pace;
};
export type Input = {
  mandate: Mandate & { goal: Goal }; plan: Plan; account: Account | undefined; mode: Mode;
  now: number; firstAt: number; caps: Caps; budgetLeft: bigint; held?: Held;
};

const min = (a: bigint, b: bigint) => a < b ? a : b;
const max = (a: bigint, b: bigint) => a > b ? a : b;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** From one purchase to the next: the first call after the interval has passed. */
export function stepMinutes(interval: number, every: number, confirm: Mandate["confirm"]): number {
  const after = (minutes: number) => every * (Math.floor(minutes / every) + 1);
  return confirm === "finalized" ? Math.max(after(interval), after(FINALITY_MINUTES)) : after(interval);
}

/** What the confirmed purchases add up to. A paper purchase quotes nothing, so it received an unknown amount. */
function progressOf(goal: Goal, account: Account | undefined, mode: Mode): bigint | undefined {
  if (goal.kind === "spend") return BigInt((mode === "paper" ? account?.paper : account?.spent) ?? 0);
  return mode === "paper" ? undefined : BigInt(account?.guaranteedOut ?? 0);
}

export function goalReached(goal: Goal, account: Account | undefined, mode: Mode): boolean {
  const progress = progressOf(goal, account, mode);
  return progress !== undefined && progress >= BigInt(goal.amount);
}

export const deadlineClosed = (goal: Goal, now: number): boolean => goal.priority !== "amount" && now >= Date.parse(goal.deadline);

export function capsOf(policy: Policy | undefined, token: string): Caps {
  const found = Object.entries(policy?.mcp.evm.assets ?? {}).find(([asset]) => asset.toLowerCase() === getAddress(token).toLowerCase())?.[1];
  if (!found) return {};
  return { maxBatch: BigInt(found.max_batch), ...(found.ask_above === undefined ? {} : { askAbove: BigInt(found.ask_above) }) };
}

/** The largest purchase that no rule refuses, and the rule that sets it. It is never under the base amount. */
function capOf(mandate: Mandate, caps: Caps, base: bigint): { cap: bigint; by: CappedBy } {
  let cap = BigInt(mandate.max_amount), by: CappedBy = "max_amount";
  if (caps.maxBatch !== undefined && caps.maxBatch < cap) [cap, by] = [caps.maxBatch, "max_batch"];
  if (caps.askAbove !== undefined && caps.askAbove < cap) [cap, by] = [caps.askAbove, "ask_above"];
  return { cap: max(cap, base), by };
}

export function estimate({ mandate, plan, account, mode, now, firstAt, caps, budgetLeft, held }: Input): Estimate {
  const { goal } = mandate;
  const base = BigInt(plan.amountIn);
  const deadline = Date.parse(goal.deadline), validUntil = Date.parse(mandate.valid_until);
  const late = goal.priority === "amount" && now >= deadline;
  const horizon = late ? validUntil : Math.min(deadline, validUntil);

  const progress = progressOf(goal, account, mode);
  // What may still arrive is no progress, yet buying it again could pass the goal.
  const pending = mode === "paper" ? 0n : (goal.kind === "spend" ? held?.amountIn : held?.minimumOut) ?? 0n;
  const left = progress === undefined ? undefined : max(BigInt(goal.amount) - progress - pending, 0n);
  // Receive: no more input than the worst price that the mandate allows.
  const need = left === undefined || goal.kind === "spend" ? left : ceilDiv(left * BigInt(mandate.min_rate.in), BigInt(mandate.min_rate.out));

  const slotsFor = (interval: number) => {
    const step = stepMinutes(interval, goal.tick_every_minutes, mandate.confirm);
    const slots = firstAt < horizon ? 1 + Math.floor((horizon - 1 - firstAt) / (step * MINUTE)) : 0;
    const counted = goal.priority === "deadline" && slots > 0 ? Math.max(1, Math.floor(slots * 4 / 5)) : slots;
    return { step, slots, counted };
  };
  const planned = slotsFor(plan.intervalMinutes);
  const shortest = slotsFor(mandate.min_interval_minutes);
  const { cap, by } = capOf(mandate, caps, base);

  const choose = (): Pace => {
    const usual = (sizing: Sizing): Pace => ({ amountIn: base, intervalMinutes: plan.intervalMinutes, sizing });
    if (need === undefined) return usual("progress_unknown");
    if (planned.slots === 0) return usual("no_slots");
    if (!goal.catch_up || base * BigInt(planned.counted) >= need) return usual("base");
    const wanted = ceilDiv(need, BigInt(planned.counted));
    if (wanted <= cap) return { ...usual("catch_up_amount"), amountIn: wanted };
    if (mandate.min_interval_minutes >= plan.intervalMinutes) return { ...usual("catch_up_amount"), amountIn: cap, cappedBy: by };
    return { amountIn: max(base, min(cap, ceilDiv(need, BigInt(shortest.counted)))), intervalMinutes: mandate.min_interval_minutes,
      sizing: "catch_up_interval", cappedBy: by };
  };
  let pace = choose();
  if (need !== undefined && need < pace.amountIn) pace = { ...pace, amountIn: need, sizing: "goal_remainder" };
  if (budgetLeft < pace.amountIn) pace = { ...pace, amountIn: budgetLeft, sizing: "budget_remainder" };

  const most = goal.catch_up ? cap * BigInt(shortest.slots) : base * BigInt(planned.slots);
  const reachable = need === undefined ? undefined : min(need, min(budgetLeft, most));
  return {
    ...(progress === undefined ? {} : { progress }),
    ...(need === undefined ? {} : { need, reachable: reachable!, shortfall: need - reachable! }),
    reached: goalReached(goal, account, mode), late, horizon, stepMinutes: planned.step,
    slots: planned.slots, countedSlots: planned.counted, pace,
  };
}
