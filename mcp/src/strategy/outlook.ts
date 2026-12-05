// What the report says about a goal: the estimate, what conflicts with it and
// what a person could change. It is an estimate, never a permission.
import type { Mode, Policy } from "../policy/engine.js";
import { capsOf, estimate, stepMinutes, type Estimate } from "./goal.js";
import { heldReverts, PRICE_CODES, type Account, type Tick } from "./journal.js";
import { planError, type Goal, type Mandate, type Plan } from "./mandate.js";

const MINUTE = 60_000;
const DAY = 86_400_000;

export type Pause = { code: "rate" | "deadline"; since: string };
/** The part of `get_policy` that is read here. */
export type Limits = { remaining?: { session_sat: number; daily_sat: number } };
type Concedes = Goal["priority"] | "none";
export type Option = {
  code: "wait" | "lower_interval" | "extend_deadline" | "raise_max_amount" | "lower_min_rate" | "accept_shortfall" | "raise_policy_limit";
  concedes: Concedes; against_priority: boolean; [value: string]: unknown;
};
export type OutlookInput = {
  mandate: Mandate & { goal: Goal }; plan: Plan; account: Account | undefined; mode: Mode; now: number; budgetLeft: bigint;
  ticks: Tick[]; lastTickAt: number | undefined; policy: Policy | undefined; limits: Limits | undefined; pause?: Pause;
};

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const text = (value: bigint | undefined) => value === undefined ? "unknown" : String(value);
const iso = (at: number) => new Date(at).toISOString();

type Gap = { bps: number; out: string } | "unknown";

/** How far the quote of the last price refusal was under the floor of the mandate. */
function priceGap({ mandate, ticks }: OutlookInput): Gap | undefined {
  const last = ticks.findLast(tick => tick.mandateId === mandate.id && tick.code !== undefined && PRICE_CODES.includes(tick.code));
  if (!last) return undefined;
  if (last.minimumOut === undefined) return "unknown";
  const rate = { in: BigInt(mandate.min_rate.in), out: BigInt(mandate.min_rate.out) };
  const amountIn = BigInt(last.amountIn), quoted = BigInt(last.minimumOut);
  const required = ceilDiv(amountIn * rate.out, rate.in);
  // A quote above the floor was refused by another rule, whose floor is not known here.
  if (quoted >= required) return "unknown";
  return { bps: Number(ceilDiv((required - quoted) * 10_000n, required)), out: String(quoted * rate.in / amountIn) };
}

function satsOf({ ticks, limits }: OutlookInput, { need, pace }: Estimate) {
  const feeSat = ticks.findLast(tick => tick.feeSat !== undefined)?.feeSat;
  const left = limits?.remaining;
  if (!feeSat || !left || need === undefined || pace.amountIn === 0n) return undefined;
  const purchases = Number(ceilDiv(need, pace.amountIn));
  const covers = (sat: number) => Math.floor(sat / feeSat);
  return {
    view: { feeSat, purchases, covered: covers(Math.min(left.session_sat, left.daily_sat)) },
    short: (["session_sat", "daily_sat"] as const).filter(name => covers(left[name]) < purchases),
  };
}

function assetDailyShort({ mandate, policy, now }: OutlookInput, { need, horizon }: Estimate): boolean {
  const found = Object.entries(policy?.mcp.evm.assets ?? {}).find(([asset]) => asset.toLowerCase() === mandate.token_in.toLowerCase())?.[1];
  const days = Math.ceil((horizon - now) / DAY);
  return !!found && need !== undefined && days > 0 && BigInt(found.max_daily) * BigInt(days) < need;
}

export function outlook(input: OutlookInput) {
  const { mandate, plan, account, mode, now, budgetLeft, lastTickAt, policy, pause } = input;
  const { goal } = mandate;
  const every = goal.tick_every_minutes;
  const firstAt = Math.max(now, account?.nextEligibleAt ?? 0) + every * MINUTE;
  const caps = capsOf(policy, mandate.token_in);
  const held = heldReverts(input.ticks, mandate.id);
  const pending = mode === "paper" ? 0n : goal.kind === "spend" ? held.amountIn : held.minimumOut;
  const common = { mandate, plan, account, mode, now, firstAt, caps, budgetLeft, held };
  const found = estimate(common);
  const shortest = estimate({ ...common, plan: { ...plan, intervalMinutes: mandate.min_interval_minutes } });
  const { need, reached, slots, pace, horizon } = found;
  // No tick buys under a plan outside the mandate, so nothing is reachable with it.
  const outside = planError(plan, mandate);
  const reachable = outside && need !== undefined ? 0n : found.reachable;
  const shortfall = outside ? need : found.shortfall;
  const open = need !== undefined && !reached;
  const gap = priceGap(input);
  const sats = satsOf(input, found);

  const satsShort = !reached && (sats?.short.length ?? 0) > 0;
  const dailyShort = !reached && assetDailyShort(input, found);
  const conflicts = reached ? [] : [
    ...(outside ? ["plan_outside_mandate"] : []),
    ...(!outside && open && slots > 0 && reachable! < (need < budgetLeft ? need : budgetLeft) ? ["pace_short"] : []),
    ...(slots === 0 ? ["no_slots"] : []),
    ...(found.late ? ["late"] : []),
    ...(open && budgetLeft < need ? ["budget_below_need"] : []),
    ...(satsShort ? ["sats_limit_short"] : []),
    ...(dailyShort ? ["asset_daily_short"] : []),
    ...(Date.parse(mandate.valid_until) < Date.parse(goal.deadline) ? ["mandate_expires_before_deadline"] : []),
    ...(lastTickAt !== undefined && now - lastTickAt > 2 * every * MINUTE ? ["ticks_missing"] : []),
  ];

  const options: Option[] = [];
  const offer = (code: Option["code"], concedes: Concedes, values: Record<string, unknown> = {}) =>
    options.push({ code, concedes, against_priority: concedes === goal.priority, ...values });
  const decide = !reached && (conflicts.length > 0 || pause !== undefined);
  if (decide) {
    offer("wait", "deadline");
    if (plan.intervalMinutes > mandate.min_interval_minutes) offer("lower_interval", "none", { intervalMinutes: mandate.min_interval_minutes });
    if (open && pace.amountIn > 0n) {
      let purchases = Number(ceilDiv(need, pace.amountIn));
      // The reserve of a deadline goal needs room too.
      if (goal.priority === "deadline") purchases = Math.ceil(purchases * 5 / 4);
      const until = firstAt + (purchases - 1) * stepMinutes(pace.intervalMinutes, every, mandate.confirm) * MINUTE + MINUTE;
      if (until > horizon) {
        offer("extend_deadline", "deadline", { deadline: iso(until), ...(until > Date.parse(mandate.valid_until) ? { valid_until: iso(until) } : {}) });
      }
      if (shortest.countedSlots > 0) {
        const wanted = ceilDiv(need, BigInt(shortest.countedSlots));
        if (wanted > BigInt(mandate.max_amount)) offer("raise_max_amount", "none", { max_amount: String(wanted), intervalMinutes: mandate.min_interval_minutes });
      }
    }
    if (typeof gap === "object") offer("lower_min_rate", "price", { min_rate: { in: mandate.min_rate.in, out: gap.out }, bps: gap.bps, policy_too: true });
    if (shortfall !== undefined && shortfall > 0n) offer("accept_shortfall", "amount", { shortfall: String(shortfall) });
    const policyLimits = [
      ...(satsShort ? sats!.short : []),
      ...(dailyShort ? ["max_daily"] : []),
      ...(pace.cappedBy === "max_batch" || pace.cappedBy === "ask_above" ? [pace.cappedBy] : []),
    ];
    if (policyLimits.length) offer("raise_policy_limit", "none", { limits: policyLimits });
  }

  const intervals = { amountIn: plan.amountIn, intervalMinutes: plan.intervalMinutes };
  return {
    kind: goal.kind, amount: goal.amount, deadline: goal.deadline, priority: goal.priority,
    progress: text(found.progress),
    remaining: text(found.progress === undefined ? undefined : BigInt(goal.amount) > found.progress ? BigInt(goal.amount) - found.progress : 0n),
    ...(pending > 0n ? { held: String(pending) } : {}),
    need: text(need), reached,
    base: intervals,
    next: { amountIn: String(pace.amountIn), intervalMinutes: pace.intervalMinutes, sizing: pace.sizing, ...(pace.cappedBy ? { cappedBy: pace.cappedBy } : {}) },
    ...(outside ? { planError: outside } : {}),
    slots, countedSlots: found.countedSlots, ...(goal.priority === "deadline" ? { reserve: "4/5" as const } : {}),
    stepMinutes: found.stepMinutes, reachable: text(reachable), shortfall: text(shortfall),
    conditions: ["calls_on_period", "every_purchase_succeeds", "price_not_below_floor", ...(mandate.confirm === "finalized" ? ["finality_15_minutes"] : [])],
    ...(gap === undefined ? {} : { priceGap: gap === "unknown" ? gap : { bps: gap.bps } }),
    sats: sats?.view ?? "unknown" as const,
    // Options that give up what the goal protects come last.
    conflicts, options: options.sort((a, b) => Number(a.against_priority) - Number(b.against_priority)),
    ...(pause ? { pause } : {}),
  };
}
export type Outlook = ReturnType<typeof outlook>;

export type Assume = { deadline?: string | undefined; maxAmount?: string | undefined; intervalMinutes?: number | undefined };

/** The same outlook with other numbers. Nothing of it is stored. */
export function assumed(input: OutlookInput, assume: Assume) {
  const { mandate, plan } = input;
  const deadline = assume.deadline ?? mandate.goal.deadline;
  const longer = assume.deadline !== undefined && Date.parse(deadline) > Date.parse(mandate.valid_until);
  return {
    assumption: true as const, input: assume,
    ...outlook({
      ...input,
      mandate: { ...mandate, max_amount: assume.maxAmount ?? mandate.max_amount, ...(longer ? { valid_until: deadline } : {}), goal: { ...mandate.goal, deadline } },
      plan: { ...plan, intervalMinutes: assume.intervalMinutes ?? plan.intervalMinutes },
    }),
  };
}
