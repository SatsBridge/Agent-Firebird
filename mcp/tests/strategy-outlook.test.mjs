// The outlook of a goal: conflicts, options and their order, price gap and sats.
import { test } from "node:test";
import assert from "node:assert/strict";
import { outlook } from "../dist/strategy/outlook.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2026-12-05T00:00:00Z");
const iso = at => new Date(at).toISOString();
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
const RATE = { in: "1000000", out: "20000000000000" };

const policy = (asset = {}) => ({ mcp: { evm: { assets: { [USDC]: { max_batch: "5000000", max_daily: "100000000", ...asset } } } } });
const limits = (session_sat = 1000, daily_sat = 1000) => ({ remaining: { session_sat, daily_sat } });
const tick = patch => ({ at: NOW - HOUR, mandateId: "m1", mode: "enforce", amountIn: "1000000", outcome: "refused", ...patch });
function input({ goal = {}, mandate = {}, plan = {}, ...rest } = {}) {
  return {
    mandate: { id: "m1", enabled: true, token_in: USDC, token_out: WETH, max_amount: "2000000", min_interval_minutes: 360,
      total_budget: "20000000", min_rate: RATE, confirm: "verified", valid_until: iso(NOW + 1000 * HOUR), ...mandate,
      goal: { kind: "spend", amount: "14000000", deadline: iso(NOW + 72 * HOUR), catch_up: true, priority: "price",
        tick_every_minutes: 5, ...goal } },
    plan: { amountIn: "1000000", intervalMinutes: 480, budget: "20000000", ...plan },
    account: undefined, mode: "enforce", now: NOW, budgetLeft: 20_000_000n, ticks: [], lastTickAt: undefined,
    policy: policy(), limits: limits(), ...rest,
  };
}
const codes = found => found.options.map(option => option.code);
const option = (found, code) => found.options.find(item => item.code === code);

test("a goal on pace has the base and the next purchase, and nothing to decide", () => {
  const found = outlook(input());
  assert.deepEqual([found.kind, found.amount, found.deadline, found.priority, found.progress, found.remaining, found.need, found.reached],
    ["spend", "14000000", iso(NOW + 72 * HOUR), "price", "0", "14000000", "14000000", false]);
  assert.deepEqual(found.base, { amountIn: "1000000", intervalMinutes: 480 });
  assert.deepEqual(found.next, { amountIn: "1555556", intervalMinutes: 480, sizing: "catch_up_amount" });
  assert.deepEqual([found.slots, found.countedSlots, found.reserve, found.stepMinutes, found.reachable, found.shortfall], [9, 9, undefined, 485, "14000000", "0"]);
  assert.deepEqual(found.conditions, ["calls_on_period", "every_purchase_succeeds", "price_not_below_floor"]);
  assert.deepEqual([found.conflicts, found.options, found.priceGap, found.sats, found.pause], [[], [], undefined, "unknown", undefined]);
});

test("the reserve of a deadline goal is named, and finalized is a condition", () => {
  const found = outlook(input({ goal: { priority: "deadline" }, mandate: { confirm: "finalized" } }));
  assert.equal(found.reserve, "4/5");
  assert.ok(found.conditions.includes("finality_15_minutes"));
});

test("a pace that is short names what could give, the protected value last", () => {
  const found = outlook(input({ mandate: { max_amount: "1000000" } }));
  assert.deepEqual([found.conflicts, found.next.cappedBy, found.shortfall], [["pace_short"], "max_amount", "2000000"]);
  assert.deepEqual(codes(found), ["wait", "lower_interval", "extend_deadline", "raise_max_amount", "accept_shortfall"]);
  assert.equal(option(found, "lower_interval").intervalMinutes, 360);
  assert.equal(option(found, "raise_max_amount").max_amount, "1166667");
  assert.ok(Date.parse(option(found, "extend_deadline").deadline) > NOW + 72 * HOUR);
  assert.equal(option(found, "extend_deadline").valid_until, undefined);
  assert.equal(option(found, "accept_shortfall").shortfall, "2000000");
  assert.ok(found.options.every(item => !("id" in item)));
  const strict = outlook(input({ goal: { priority: "deadline" }, mandate: { max_amount: "1000000" } }));
  assert.deepEqual(strict.options.filter(item => item.against_priority).map(item => item.code), ["wait", "extend_deadline"]);
  assert.deepEqual(codes(strict).slice(-2), ["wait", "extend_deadline"]);
});

test("the deadline offered holds the purchases that are missing", () => {
  for (const priority of ["price", "deadline"]) {
    const short = input({ goal: { priority }, mandate: { max_amount: "1000000" } });
    const { deadline, valid_until } = option(outlook(short), "extend_deadline");
    assert.equal(valid_until, undefined);
    const again = outlook({ ...short, mandate: { ...short.mandate, goal: { ...short.mandate.goal, deadline } } });
    assert.deepEqual([again.shortfall, again.conflicts.includes("pace_short")], ["0", false], priority);
  }
});

test("a mandate that ends before the deadline is named, and the offer moves both", () => {
  const found = outlook(input({ mandate: { valid_until: iso(NOW + 24 * HOUR) } }));
  assert.ok(found.conflicts.includes("mandate_expires_before_deadline"));
  const offer = option(found, "extend_deadline");
  assert.equal(offer.valid_until, offer.deadline);
});

test("a budget that ends before the goal still gives a report and options", () => {
  const found = outlook(input({ budgetLeft: 0n, ticks: [tick({ outcome: "bought", feeSat: 10 })] }));
  assert.deepEqual([found.conflicts, found.next.amountIn, found.sats], [["budget_below_need"], "0", "unknown"]);
  assert.deepEqual(codes(found), ["wait", "lower_interval", "accept_shortfall"]);
});

test("without a slot left nothing is divided by it", () => {
  const found = outlook(input({ now: NOW + 73 * HOUR }));
  assert.deepEqual([found.slots, found.conflicts, found.next.sizing], [0, ["no_slots"], "no_slots"]);
  assert.deepEqual(codes(found), ["wait", "lower_interval", "extend_deadline", "accept_shortfall"]);
});

test("after the deadline an amount goal is late", () => {
  const found = outlook(input({ goal: { priority: "amount" }, now: NOW + 73 * HOUR }));
  assert.ok(found.conflicts.includes("late"));
});

test("the sats that are left are counted in purchases", () => {
  const found = outlook(input({ ticks: [tick({ outcome: "bought", feeSat: 7 }), tick({ outcome: "bought", feeSat: 10 }), tick({})], limits: limits(50, 900) }));
  assert.deepEqual(found.sats, { feeSat: 10, purchases: 9, covered: 5 });
  assert.deepEqual(found.conflicts, ["sats_limit_short"]);
  assert.deepEqual(option(found, "raise_policy_limit").limits, ["session_sat"]);
  const daily = outlook(input({ ticks: [tick({ feeSat: 10 })], limits: limits(900, 50) }));
  assert.deepEqual(option(daily, "raise_policy_limit").limits, ["daily_sat"]);
  for (const missing of [{ limits: {} }, { ticks: [tick({ feeSat: 0 })] }, { limits: undefined }]) {
    assert.equal(outlook(input({ ticks: [tick({ feeSat: 10 })], ...missing })).sats, "unknown");
  }
});

test("the daily limit of the asset and the caps of the policy are named", () => {
  const found = outlook(input({ policy: policy({ max_daily: "4000000", ask_above: "1200000" }) }));
  assert.deepEqual([found.conflicts, found.next.cappedBy], [["asset_daily_short"], "ask_above"]);
  assert.deepEqual(option(found, "raise_policy_limit").limits, ["max_daily", "ask_above"]);
  assert.deepEqual(outlook(input({ now: NOW + 73 * HOUR, policy: policy({ max_daily: "1" }) })).conflicts, ["no_slots"]);
  assert.deepEqual(outlook(input({ policy: undefined })).conflicts, []);
});

test("calls that stopped for more than two periods are named", () => {
  assert.deepEqual(outlook(input({ lastTickAt: NOW - 10 * MINUTE })).conflicts, []);
  const found = outlook(input({ lastTickAt: NOW - 11 * MINUTE }));
  assert.deepEqual([found.conflicts, codes(found)], [["ticks_missing"], ["wait", "lower_interval"]]);
});

test("the price gap is that of the last price refusal with a quote", () => {
  const refused = patch => outlook(input({ mandate: { max_amount: "1000000" }, ticks: [
    tick({ code: "rate_below_mandate", minimumOut: "19000000000000" }), tick({ mandateId: "m0", code: "rate_below_mandate", minimumOut: "1" }), ...patch] }));
  const gap = refused([]);
  assert.deepEqual(gap.priceGap, { bps: 500 });
  assert.deepEqual(option(gap, "lower_min_rate"), { code: "lower_min_rate", concedes: "price", against_priority: true,
    min_rate: { in: "1000000", out: "19000000000000" }, bps: 500, policy_too: true });
  assert.equal(codes(gap).at(-1), "lower_min_rate");
  for (const last of [tick({ code: "swap_rate_below_floor" }), tick({ code: "swap_rate_below_floor", minimumOut: "20000000000000" })]) {
    const unknown = refused([last]);
    assert.deepEqual([unknown.priceGap, option(unknown, "lower_min_rate")], ["unknown", undefined]);
  }
});

test("a pause asks for a decision even without a conflict", () => {
  const found = outlook(input({ pause: { code: "rate", since: iso(NOW) } }));
  assert.deepEqual([found.pause, found.conflicts, codes(found)[0]], [{ code: "rate", since: iso(NOW) }, [], "wait"]);
});

test("a reached goal has no conflict and nothing to decide", () => {
  const found = outlook(input({ account: { spent: "14000000", paper: "0", buys: 1, guaranteedOut: "0", nextEligibleAt: 0 }, lastTickAt: 1 }));
  assert.deepEqual([found.reached, found.remaining, found.conflicts, found.options], [true, "0", [], []]);
});

test("unknown progress is said, not guessed", () => {
  const found = outlook(input({ goal: { kind: "receive" }, mode: "paper" }));
  assert.deepEqual([found.progress, found.remaining, found.need, found.reachable, found.shortfall, found.sats], ["unknown", "unknown", "unknown", "unknown", "unknown", "unknown"]);
  assert.deepEqual([found.next.sizing, found.conflicts], ["progress_unknown", []]);
});
