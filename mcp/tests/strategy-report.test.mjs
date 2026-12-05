// The DCA report: sums, ticks and vault balances, read without a login.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { goalYaml, MINIMUM, MINUTE, PLAN, USDC, WETH, world } from "./fixtures/dca.mjs";
import { safeAddress } from "./fixtures/vault.mjs";

test("before a plan and a mandate the strategy is off, and nothing is logged in", async t => {
  const w = await world(t, { plan: null, mandate: null });
  const report = await w.p.dca.report();
  assert.deepEqual([report.state, report.mandate, report.plan, report.ticks, report.paused], ["off", { status: "off" }, undefined, [], []]);
  assert.deepEqual(report.balances, { unavailable: "no_safe_address" });
  assert.deepEqual([w.wallet.logins, w.wallet.signs.length, w.state.requests.length], [0, 0, 0]);
});

test("a plan is ready, then waits for its slot; sums, ticks and balances follow", async t => {
  const w = await world(t);
  const ready = await w.p.dca.report();
  assert.deepEqual([ready.state, ready.mode, ready.plan, ready.spent, ready.reserved, ready.remaining, ready.nextEligibleAt, ready.spend_enabled],
    ["ready", "enforce", PLAN, "0", "0", "3000000", undefined, true]);
  assert.deepEqual([ready.mandate.status, ready.mandate.id, ready.mandate.token_in, ready.mandate.confirm], ["ok", "m1", USDC, "finalized"]);
  w.autoMine(w.p);
  w.done(await w.p.tick());
  w.state.chain.tokens.set(WETH.toLowerCase(), 5n);
  const signs = w.wallet.signs.length, logins = w.wallet.logins;
  const report = await w.p.dca.report();
  assert.deepEqual([report.state, report.spent, report.remaining, report.buys, report.guaranteedOut], ["waiting", "1000000", "2000000", 1, MINIMUM]);
  assert.ok(Date.parse(report.nextEligibleAt) - Date.parse(report.lastTickAt) >= 59 * MINUTE);
  const [tick] = report.ticks;
  assert.deepEqual([tick.outcome, tick.amountIn, tick.minimumOut, tick.feeSat, tick.mode, tick.at.endsWith("Z")], ["bought", "1000000", MINIMUM, 10, "enforce", true]);
  const { block, time, ...balances } = report.balances;
  assert.deepEqual([block, typeof time], ["200", "string"]);
  assert.deepEqual(balances, { safe: safeAddress, eth: "1000000000000000000",
    token_in: { address: USDC, balance: "1000000000" }, token_out: { address: WETH, balance: "5" } });
  assert.deepEqual([w.wallet.signs.length, w.wallet.logins], [signs, logins]);
});

test("what Helios cannot read is unavailable, not zero", async t => {
  const w = await world(t);
  w.autoMine(w.p);
  w.done(await w.p.tick());
  w.state.chain.tokens.delete(WETH.toLowerCase());
  assert.deepEqual((await w.p.dca.report()).balances.token_out, { address: WETH, unavailable: "balance_unavailable" });
  await rm(`${w.mandateDir}/dca.yaml`);
  const off = await w.p.dca.report();
  assert.deepEqual([off.state, off.balances.eth, off.balances.token_in, off.ticks.length], ["off", "1000000000000000000", undefined, 1]);
  w.state.chain.down = true;
  const down = await w.p.dca.report();
  assert.match(down.balances.unavailable, /Helios/);
  assert.equal(down.ticks[0].outcome, "bought");
});

test("each pause is named, and a plan outside the mandate is off", async t => {
  const w = await world(t);
  assert.equal((await w.p.dca.pause()).paused, true);
  await w.mandate({ enabled: false, valid_until: '"2001-01-01T00:00:00Z"' });
  const report = await w.p.dca.report();
  assert.deepEqual([report.state, report.paused], ["paused", ["agent", "mandate", "expired"]]);
  await w.p.dca.resume();
  await w.mandate({ max_amount: '"999999"' });
  const narrowed = await w.p.dca.report();
  assert.deepEqual([narrowed.state, narrowed.plan_error], ["off", "amount_above_mandate"]);
});

test("an open tick shows as open; twenty ticks are listed, newest first; outside text is one line of data", async t => {
  const w = await world(t);
  w.done(await w.p.tick());
  assert.equal((await w.p.dca.report()).state, "open");
  await w.p.dca.journal.change(state => {
    for (let i = 0; i < 25; i++) state.ticks.push({ at: i, mandateId: "m0", mode: "enforce", amountIn: "1", outcome: "refused", reason: `line\n${i}` });
  });
  const { ticks } = await w.p.dca.report();
  assert.deepEqual([ticks.length, ticks[0].reason_data, "reason" in ticks[0]], [20, "line 24", false]);
});

const GOAL = patch => ({ goal: goalYaml(patch), max_amount: '"1000000"' });

test("without a goal the report has none", async t => {
  const w = await world(t);
  assert.equal("goal" in await w.p.dca.report({ intervalMinutes: 1 }), false);
});

test("a goal shows the base and the next purchase; a plan is needed for it", async t => {
  const w = await world(t, { mandate: { goal: goalYaml({ deadline: `"${new Date(Date.now() + 3 * 60 * MINUTE).toISOString()}"` }), max_amount: '"2000000"' } });
  const { goal } = await w.p.dca.report();
  assert.deepEqual([goal.base.amountIn, goal.next.amountIn, goal.next.sizing, goal.remaining], ["1000000", "1000000", "base", "3000000"]);
  const empty = await world(t, { plan: null, mandate: GOAL() });
  assert.equal("goal" in await empty.p.dca.report(), false);
});

test("a policy refusal without a quote leaves the price gap unknown", async t => {
  const w = await world(t, { mandate: GOAL() });
  Object.assign(w.p.engine.answer, { decision: "deny", code: "swap_rate_below_floor" });
  assert.equal(w.done(await w.p.tick()).code, "swap_rate_below_floor");
  const { goal } = await w.p.dca.report({ deadline: new Date(Date.now()).toISOString() });
  assert.equal(goal.priceGap, "unknown");
  assert.ok(goal.assumed.options.every(item => item.code !== "lower_min_rate"));
});

test("a refusal by the mandate gives the price gap in basis points", async t => {
  const w = await world(t, { mandate: { ...GOAL(), min_rate: '{in: "1000000", out: "22000000000000"}' } });
  assert.equal(w.done(await w.p.tick()).code, "rate_below_mandate");
  const { goal } = await w.p.dca.report();
  assert.equal(goal.priceGap.bps, 460);
});

test("what if is computed apart, saves nothing and signs nothing", async t => {
  const soon = new Date(Date.now() + 30 * MINUTE).toISOString();
  const w = await world(t, { mandate: GOAL({ deadline: `"${soon}"` }) });
  const before = await readFile(w.journalFile, "utf8");
  const later = new Date(Date.now() + 30 * 24 * 60 * MINUTE).toISOString();
  const { goal } = await w.p.dca.report({ deadline: later, maxAmount: "2000000", intervalMinutes: 120 });
  assert.deepEqual([goal.conflicts, goal.deadline], [["pace_short"], soon]);
  assert.deepEqual([goal.assumed.assumption, goal.assumed.input, goal.assumed.deadline, goal.assumed.base.intervalMinutes, goal.assumed.conflicts],
    [true, { deadline: later, maxAmount: "2000000", intervalMinutes: 120 }, later, 120, []]);
  const past = await w.p.dca.report({ deadline: new Date(Date.parse("2100-01-01")).toISOString() });
  assert.deepEqual(past.goal.assumed.conflicts, []);
  assert.equal(await readFile(w.journalFile, "utf8"), before);
  assert.deepEqual([w.wallet.logins, w.wallet.signs.length], [0, 0]);
});

for (const [name, assume, error] of [
  ["an interval under the mandate", { intervalMinutes: 1 }, "interval_below_mandate"],
  ["a largest purchase under the plan", { maxAmount: "999999" }, "amount_above_mandate"],
]) {
  test(`what if with ${name} says that the plan would not be allowed`, async t => {
    const w = await world(t, { mandate: GOAL() });
    const { goal } = await w.p.dca.report(assume);
    assert.deepEqual([goal.assumed.planError, goal.assumed.conflicts[0], goal.assumed.reachable, goal.assumed.shortfall],
      [error, "plan_outside_mandate", "0", "3000000"]);
    assert.deepEqual([goal.planError, goal.conflicts.includes("plan_outside_mandate")], [undefined, false]);
  });
}
