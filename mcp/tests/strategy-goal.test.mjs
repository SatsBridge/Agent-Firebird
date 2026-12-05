// The goal of a DCA: what is left, the slots until the horizon, and the next purchase.
import { test } from "node:test";
import assert from "node:assert/strict";
import { capsOf, deadlineClosed, estimate, goalReached, stepMinutes } from "../dist/strategy/goal.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2026-12-05T00:00:00Z");
const iso = at => new Date(at).toISOString();
const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";

function input({ goal = {}, mandate = {}, plan = {}, ...rest } = {}) {
  return {
    mandate: { id: "m1", enabled: true, token_in: USDC, token_out: WETH, max_amount: "2000000", min_interval_minutes: 360,
      total_budget: "20000000", min_rate: { in: "1000000", out: "20000000000000" }, confirm: "verified",
      valid_until: iso(NOW + 1000 * HOUR), ...mandate,
      goal: { kind: "spend", amount: "14000000", deadline: iso(NOW + 72 * HOUR), catch_up: true, priority: "price",
        tick_every_minutes: 5, ...goal } },
    plan: { amountIn: "1000000", intervalMinutes: 480, budget: "20000000", ...plan },
    account: undefined, mode: "enforce", now: NOW, firstAt: NOW, caps: {}, budgetLeft: 20_000_000n, ...rest,
  };
}
const account = patch => ({ spent: "0", paper: "0", buys: 0, guaranteedOut: "0", nextEligibleAt: 0, ...patch });

test("catch-up raises the amount first", () => {
  const found = estimate(input());
  assert.deepEqual([found.slots, found.pace.amountIn, found.pace.sizing, found.pace.intervalMinutes], [9, 1_555_556n, "catch_up_amount", 480]);
  assert.deepEqual([found.progress, found.need, found.reached, found.late, found.stepMinutes, found.countedSlots], [0n, 14_000_000n, false, false, 485, 9]);
  assert.deepEqual([found.reachable, found.shortfall, found.pace.cappedBy, found.horizon], [14_000_000n, 0n, undefined, NOW + 72 * HOUR]);
});

test("at the cap the interval shortens, and the shortfall is named", () => {
  const { pace, shortfall } = estimate(input({ mandate: { max_amount: "1000000" } }));
  assert.deepEqual([pace.amountIn, pace.intervalMinutes, pace.sizing, pace.cappedBy, shortfall],
    [1_000_000n, 360, "catch_up_interval", "max_amount", 2_000_000n]);
});

test("at the cap without a shorter interval the amount stays at the cap", () => {
  const { pace } = estimate(input({ mandate: { max_amount: "1200000", min_interval_minutes: 480 } }));
  assert.deepEqual([pace.amountIn, pace.intervalMinutes, pace.sizing, pace.cappedBy], [1_200_000n, 480, "catch_up_amount", "max_amount"]);
});

test("deadline priority keeps a fifth of the slots in reserve", () => {
  const found = estimate(input({ goal: { priority: "deadline" } }));
  assert.deepEqual([found.slots, found.countedSlots, found.pace.amountIn], [9, 7, 2_000_000n]);
  const one = estimate(input({ goal: { priority: "deadline", deadline: iso(NOW + MINUTE) } }));
  assert.deepEqual([one.slots, one.countedSlots], [1, 1]);
});

test("ask_above and max_batch cap the amount; without ask_above it does not", () => {
  assert.equal(estimate(input({ caps: { askAbove: 1_200_000n } })).pace.cappedBy, "ask_above");
  assert.equal(estimate(input({ caps: { maxBatch: 1_100_000n, askAbove: 1_200_000n } })).pace.cappedBy, "max_batch");
  assert.equal(estimate(input({ caps: {} })).pace.cappedBy, undefined);
});

test("a cap under the base amount does not shrink the purchase", () => {
  assert.equal(estimate(input({ caps: { askAbove: 1n } })).pace.amountIn, 1_000_000n);
});

test("a call period equal to the interval doubles the step", () => {
  assert.equal(stepMinutes(60, 60, "verified"), 120);
  assert.equal(stepMinutes(1, 5, "finalized"), 20);
  assert.equal(stepMinutes(480, 5, "finalized"), 485);
});

test("amount priority counts to valid_until after the deadline", () => {
  const after = { now: NOW + 73 * HOUR, firstAt: NOW + 73 * HOUR };
  const late = estimate(input({ goal: { priority: "amount" }, ...after }));
  assert.deepEqual([late.late, late.slots > 0], [true, true]);
  const stopped = estimate(input(after));
  assert.deepEqual([stopped.late, stopped.slots, stopped.pace.sizing, stopped.pace.amountIn, stopped.reachable], [false, 0, "no_slots", 1_000_000n, 0n]);
});

test("no catch-up keeps the plan", () => {
  const found = estimate(input({ goal: { catch_up: false } }));
  assert.deepEqual([found.pace.amountIn, found.pace.sizing, found.pace.intervalMinutes, found.reachable, found.shortfall],
    [1_000_000n, "base", 480, 9_000_000n, 5_000_000n]);
});

test("the remainder and the budget cut the amount", () => {
  const rest = estimate(input({ account: account({ spent: "13999999" }) }));
  assert.deepEqual([rest.progress, rest.need, rest.pace.amountIn, rest.pace.sizing, rest.pace.intervalMinutes], [13_999_999n, 1n, 1n, "goal_remainder", 480]);
  const budget = estimate(input({ budgetLeft: 400_000n }));
  assert.deepEqual([budget.pace.amountIn, budget.pace.sizing, budget.reachable], [400_000n, "budget_remainder", 400_000n]);
});

test("receive needs no more than at the floor", () => {
  const found = estimate(input({ goal: { kind: "receive", amount: "200000000000001" }, account: account({ spent: "9", guaranteedOut: "100000000000000" }) }));
  assert.deepEqual([found.progress, found.need], [100_000_000_000_000n, 5_000_001n]);
});

test("receive in paper is unknown", () => {
  const found = estimate(input({ goal: { kind: "receive" }, mode: "paper" }));
  assert.deepEqual([found.progress, found.need, found.reachable, found.shortfall, found.reached], [undefined, undefined, undefined, undefined, false]);
  assert.deepEqual([found.pace.amountIn, found.pace.sizing], [1_000_000n, "progress_unknown"]);
});

test("a deadline after valid_until counts to valid_until", () => {
  const found = estimate(input({ mandate: { valid_until: iso(NOW + 24 * HOUR) } }));
  assert.deepEqual([found.horizon, found.slots], [NOW + 24 * HOUR, 3]);
});

test("a spent budget before the goal gives amount 0; no slots do not divide", () => {
  const spent = estimate(input({ budgetLeft: 0n }));
  assert.deepEqual([spent.pace.amountIn, spent.pace.sizing, spent.reachable, spent.shortfall], [0n, "budget_remainder", 0n, 14_000_000n]);
  const reached = estimate(input({ account: account({ spent: "15000000" }) }));
  assert.deepEqual([reached.reached, reached.need, reached.pace.amountIn, reached.pace.sizing], [true, 0n, 0n, "goal_remainder"]);
  const none = estimate(input({ goal: { priority: "deadline" }, firstAt: NOW + 72 * HOUR }));
  assert.deepEqual([none.slots, none.countedSlots, none.pace.sizing], [0, 0, "no_slots"]);
});

test("the goal is reached by what counts in this mode", () => {
  const { goal } = input().mandate;
  assert.equal(goalReached(goal, undefined, "enforce"), false);
  assert.equal(goalReached(goal, account({ spent: "14000000" }), "observe"), true);
  assert.equal(goalReached(goal, account({ spent: "14000000" }), "paper"), false);
  assert.equal(goalReached(goal, account({ paper: "14000000" }), "paper"), true);
  assert.equal(goalReached({ ...goal, kind: "receive" }, account({ guaranteedOut: "14000000" }), "paper"), false);
});

test("the deadline closes payments unless the amount comes first", () => {
  const { goal } = input().mandate;
  const end = Date.parse(goal.deadline);
  assert.equal(deadlineClosed(goal, end - 1), false);
  assert.equal(deadlineClosed(goal, end), true);
  assert.equal(deadlineClosed({ ...goal, priority: "deadline" }, end), true);
  assert.equal(deadlineClosed({ ...goal, priority: "amount" }, end), false);
});

test("the caps of the policy are those of the asset, whatever the case of its key", () => {
  const policy = { mcp: { evm: { assets: { [USDC.toLowerCase()]: { max_batch: "5", max_daily: "9", ask_above: "4" }, native: { max_batch: "1", max_daily: "1" } } } } };
  assert.deepEqual(capsOf(policy, USDC), { maxBatch: 5n, askAbove: 4n });
  assert.deepEqual(capsOf(policy, WETH), {});
  assert.deepEqual(capsOf({ mcp: { evm: { assets: { [USDC]: { max_batch: "5", max_daily: "9" } } } } }, USDC), { maxBatch: 5n });
  assert.deepEqual(capsOf(undefined, USDC), {});
});

test("what is held may still arrive, so it is not bought again and is not progress", () => {
  const held = { amountIn: 13_000_000n, minimumOut: 150_000_000_000_000n };
  const spend = estimate(input({ held }));
  assert.deepEqual([spend.progress, spend.need, spend.reached, spend.pace.amountIn], [0n, 1_000_000n, false, 1_000_000n]);
  const receive = estimate(input({ goal: { kind: "receive", amount: "200000000000000" }, held }));
  assert.deepEqual([receive.progress, receive.need], [0n, 2_500_000n]);
  assert.equal(estimate(input({ goal: { amount: "13000000" }, held })).pace.amountIn, 0n);
  assert.equal(estimate(input({ mode: "paper", held })).need, 14_000_000n);
});
