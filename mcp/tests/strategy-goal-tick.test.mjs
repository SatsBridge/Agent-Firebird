// A tick with a goal: the chosen amount goes through the journal, the checks and recovery.
import { test } from "node:test";
import assert from "node:assert/strict";
import { goalYaml, MINUTE, QUOTE, USDC, world } from "./fixtures/dca.mjs";

const HOUR = 60 * MINUTE;
const inMinutes = minutes => `"${new Date(Date.now() + minutes * MINUTE).toISOString()}"`;
/** Two slots of 65 minutes before the deadline, three plan purchases to go: behind. */
const behind = (goal = {}, patch = {}) => ({ max_amount: '"2000000"', goal: goalYaml({ deadline: inMinutes(90), ...goal }), ...patch });

async function start(t, mandate = behind(), options = {}) {
  const w = await world(t, { mandate, ...options });
  // The fake quoter answers the same for any input: enough for the largest purchase.
  w.state.chain.quotes.set(500, QUOTE * 2n);
  return w;
}

test("catch-up buys the amount of the estimate, and everything carries it", async t => {
  const mandate = behind();
  const w = await start(t, mandate);
  w.autoMine(w.p);
  const before = Date.now();
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.amountIn, tick.baseAmount, tick.intervalMinutes, tick.sizing],
    ["bought", "1500000", "1000000", 60, "catch_up_amount"]);
  const journal = await w.journal();
  assert.equal(journal.mandates.m1.spent, "1500000");
  assert.ok(journal.mandates.m1.nextEligibleAt >= before + HOUR);
  const prepared = w.p.engine.calls.find(call => call.tool === "prepare_swap");
  assert.equal(prepared.args.amountIn, "1500000");
});

test("without a goal a tick records no sizing", async t => {
  const w = await world(t);
  w.autoMine(w.p);
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.amountIn, "baseAmount" in tick, "intervalMinutes" in tick, "sizing" in tick], ["1000000", false, false, false]);
});

test("at the cap the shorter interval takes the slot", async t => {
  const w = await start(t, behind({ deadline: inMinutes(140) }, { max_amount: '"1000000"' }), { plan: { amountIn: "1000000", intervalMinutes: 120, budget: "3000000" } });
  w.autoMine(w.p);
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.amountIn, tick.intervalMinutes, tick.sizing], ["1000000", 60, "catch_up_interval"]);
  assert.ok((await w.journal()).mandates.m1.nextEligibleAt < Date.now() + 61 * MINUTE);
});

test("the amount stays under ask_above of the asset", async t => {
  const w = await start(t);
  await w.policy(text => text.replace("    assets:\n", `    assets:\n      "${USDC}": {max_batch: "5000000", max_daily: "10000000", ask_above: "1200000"}\n`));
  assert.equal(w.done(await w.p.tick()).amountIn, "1200000");
});

for (const step of ["decode", "sign", "pay", "paid"]) {
  test(`a catch-up purchase that dies at ${step} keeps its amount when the goal changes`, async t => {
    const mandate = behind();
    const w = await start(t, mandate);
    const reached = w.p.crashAt(step);
    void w.p.tick();
    await reached;
    w.p.kill();
    await w.mandate({ ...mandate, goal: mandate.goal.replace('"3000000"', '"2000000"') });
    const next = await w.start();
    const [open] = (await w.journal().catch(() => ({ ticks: [] }))).ticks;
    if (step === "decode") {
      assert.equal(open, undefined);
      assert.deepEqual([w.wallet.pays.length, (await w.journal()).mandates.m1.spent], [0, "0"]);
      return;
    }
    assert.equal(open.amountIn, "1500000");
    w.mine(open.userOpHash);
    const result = await next.tick();
    assert.equal(result.settled[0].amountIn, "1500000");
    assert.equal((await w.journal()).mandates.m1.spent, "1500000");
    assert.ok(w.wallet.pays.length <= 1);
  });
}

for (const [name, mandate, change, code] of [
  ["a changed goal", behind(), (w, m) => w.mandate({ ...m, goal: m.goal.replace('"3000000"', '"2900000"') }), "goal_changed"],
  ["a removed goal", behind(), (w, { goal: _goal, ...rest }) => w.mandate(rest), "goal_changed"],
  ["the deadline", behind(), w => w.later(2 * HOUR), "deadline"],
  ["a smaller largest purchase", behind(), (w, m) => w.mandate({ ...m, max_amount: '"1400000"' }), "amount_above_mandate"],
]) {
  test(`${name} during prepare: refused ${code}, no signature and no payment`, async t => {
    const w = await start(t, mandate);
    w.p.hooks.decode = () => change(w, mandate);
    const tick = w.done(await w.p.tick());
    assert.deepEqual([tick.outcome, tick.code, w.wallet.signs.length, w.wallet.pays.length], ["refused", code, 0, 0]);
  });
}

test("a longer shortest interval during prepare refuses the shortened one", async t => {
  const mandate = behind({ deadline: inMinutes(140) }, { max_amount: '"1000000"' });
  const w = await start(t, mandate, { plan: { amountIn: "1000000", intervalMinutes: 120, budget: "3000000" } });
  w.p.hooks.decode = () => w.mandate({ ...mandate, min_interval_minutes: 61 });
  assert.equal(w.done(await w.p.tick()).code, "interval_below_mandate");
});

test("a deadline that passes during the signature stops the payment", async t => {
  const w = await start(t);
  w.p.hooks.signed = () => w.later(2 * HOUR);
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, w.wallet.signs.length, w.wallet.pays.length], ["open", "deadline", 1, 0]);
});

test("a deadline that passes before the payment is marked as started stops it", async t => {
  const w = await start(t);
  const change = w.p.dca.journal.change.bind(w.p.dca.journal);
  let armed = false;
  w.p.hooks.signed = () => { armed = true; };
  w.p.dca.journal.change = edit => { if (armed) { armed = false; w.later(2 * HOUR); } return change(edit); };
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, tick.paymentStarted, w.wallet.signs.length, w.wallet.pays.length], ["open", "deadline", undefined, 1, 0]);
});

test("one unit left is bought exactly, and then the goal is reached", async t => {
  const w = await start(t);
  await w.p.dca.journal.change(state => { state.mandates.m1 = { spent: "2999999", paper: "0", buys: 3, guaranteedOut: "0", nextEligibleAt: 0 }; });
  w.autoMine(w.p);
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.amountIn, tick.sizing], ["bought", "1", "goal_remainder"]);
  assert.equal(w.skipped(await w.p.tick()), "goal_reached");
});

test("after the deadline and with a spent budget a tick skips", async t => {
  const w = await start(t, behind({ amount: '"4000000"' }));
  await w.p.dca.journal.change(state => { state.mandates.m1 = { spent: "3000000", paper: "0", buys: 3, guaranteedOut: "0", nextEligibleAt: 0 }; });
  assert.equal(w.skipped(await w.p.tick()), "budget");
  w.later(2 * HOUR);
  assert.equal(w.skipped(await w.p.tick()), "deadline");
});

test("a receive goal in paper buys the base amount", async t => {
  const w = await start(t, behind({ kind: "receive", amount: '"100000000000000"' }), { mode: "paper" });
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.amountIn, tick.sizing], ["paper", "1000000", "progress_unknown"]);
});

test("missed calls are not bought in a batch", async t => {
  const w = await start(t, behind({ deadline: inMinutes(3000) }));
  w.later(10 * HOUR);
  w.autoMine(w.p);
  w.done(await w.p.tick());
  assert.equal(w.skipped(await w.p.tick()), "too_early");
  assert.equal(w.wallet.pays.length, 1);
});

test("an open tick without the new fields is settled and not bought again", async t => {
  const w = await start(t, {});
  w.done(await w.p.tick());
  await w.mandate(behind());
  w.p.kill();
  const next = await w.start();
  assert.equal(w.skipped(await next.tick()), "open_tick");
  const [open] = (await w.journal()).ticks;
  assert.equal("sizing" in open, false);
  w.mine(open.userOpHash);
  assert.equal((await next.tick()).settled[0].outcome, "bought");
  assert.deepEqual([w.wallet.pays.length, (await w.journal()).mandates.m1.spent], [1, "1000000"]);
});

/** A goal that is far from its deadline, under a floor that the usual quote does not meet. */
const dear = (goal = {}, patch = {}) => behind({ deadline: inMinutes(3000), ...goal }, { min_rate: '{in: "1000000", out: "30000000000000"}', ...patch });
const next = async w => { w.later(61 * MINUTE); return w.p.tick(); };
const refusedBy = async (w, code) => assert.equal(w.done(await next(w)).code, code);
const deny = (w, code) => Object.assign(w.p.engine.answer, { decision: code ? "deny" : "allow", code: code ?? "" });
const priced = (t, mandate = dear()) => world(t, { mandate });

test("three refusals by the floor of the mandate pause the goal", async t => {
  const w = await priced(t);
  for (let i = 0; i < 2; i++) await refusedBy(w, "rate_below_mandate");
  assert.deepEqual((await w.p.dca.report()).paused, []);
  await refusedBy(w, "rate_below_mandate");
  const third = (await w.journal()).price.since;
  assert.equal(w.skipped(await next(w)), "paused");
  const report = await w.p.dca.report();
  assert.deepEqual([report.state, report.paused, report.goal.pause], ["paused", ["rate"], { code: "rate", since: new Date(third).toISOString() }]);
  assert.equal(report.goal.options[0].code, "wait");
  assert.ok(report.goal.options.some(option => option.code === "lower_min_rate"));
});

test("refusals of the policy floor count too, mixed with those of the mandate, and other refusals neither count nor reset", async t => {
  const w = await priced(t);
  deny(w, "swap_rate_below_floor");
  await refusedBy(w, "swap_rate_below_floor");
  deny(w);
  await refusedBy(w, "rate_below_mandate");
  deny(w, "evm_daily_limit");
  await refusedBy(w, "evm_daily_limit");
  deny(w, "swap_rate_below_floor");
  await refusedBy(w, "swap_rate_below_floor");
  assert.equal(w.skipped(await next(w)), "paused");
});

test("a purchase that passes both floors ends the series", async t => {
  const w = await priced(t);
  for (let i = 0; i < 2; i++) await refusedBy(w, "rate_below_mandate");
  w.state.chain.quotes.set(500, QUOTE * 2n);
  w.autoMine(w.p);
  assert.equal(w.done(await next(w)).outcome, "bought");
  assert.equal((await w.journal()).price, undefined);
  delete w.p.hooks.paid;
  w.state.chain.quotes.set(500, QUOTE);
  await refusedBy(w, "rate_below_mandate");
  assert.equal((await w.journal()).price.count, 1);
});

test("resume lifts the price pause, and so does a changed mandate, which counts from one", async t => {
  const w = await priced(t);
  for (let i = 0; i < 3; i++) await refusedBy(w, "rate_below_mandate");
  assert.deepEqual((await w.p.dca.resume()).paused, []);
  for (let i = 0; i < 3; i++) await refusedBy(w, "rate_below_mandate");
  await w.mandate(dear({}, { min_rate: '{in: "1000000", out: "31000000000000"}' }));
  assert.deepEqual((await w.p.dca.report()).paused, []);
  await refusedBy(w, "rate_below_mandate");
  assert.equal((await w.journal()).price.count, 1);
});

test("a mandate changed during prepare is the one that the refusal counts under", async t => {
  const mandate = dear({}, { min_rate: '{in: "1000000", out: "20000000000000"}' });
  const w = await priced(t, mandate);
  w.p.hooks.decode = () => w.mandate({ ...mandate, min_rate: '{in: "1000000", out: "30000000000000"}' });
  await refusedBy(w, "rate_below_mandate");
  delete w.p.hooks.decode;
  for (let i = 0; i < 2; i++) await refusedBy(w, "rate_below_mandate");
  assert.equal(w.skipped(await next(w)), "paused");
});

test("without a goal refusals by price never pause", async t => {
  const w = await world(t, { mandate: { min_rate: '{in: "1000000", out: "30000000000000"}' } });
  for (let i = 0; i < 4; i++) await refusedBy(w, "rate_below_mandate");
  assert.equal((await w.journal()).price, undefined);
});

test("after the deadline a price goal skips, and the report asks a person", async t => {
  const w = await start(t);
  w.later(2 * HOUR);
  assert.equal(w.skipped(await w.p.tick()), "deadline");
  const report = await w.p.dca.report();
  assert.deepEqual([report.state, report.paused, report.goal.pause.code, report.goal.conflicts], ["paused", ["deadline"], "deadline", ["no_slots"]]);
  assert.ok(report.goal.options.some(option => option.code === "extend_deadline"));
});

test("after the deadline an amount goal buys until valid_until, late", async t => {
  const w = await start(t, behind({ priority: "amount" }));
  w.later(2 * HOUR);
  w.autoMine(w.p);
  assert.equal(w.done(await w.p.tick()).outcome, "bought");
  const report = await w.p.dca.report();
  assert.deepEqual([report.paused, report.goal.conflicts.includes("late")], [[], true]);
});

test("a reached goal is done, also after the deadline and under the plan budget", async t => {
  const w = await start(t, behind({ amount: '"1000000"' }));
  w.autoMine(w.p);
  w.done(await w.p.tick());
  w.later(2 * HOUR);
  const report = await w.p.dca.report();
  assert.deepEqual([report.state, report.paused, report.goal.reached, report.goal.pause], ["done", [], true, undefined]);
});

test("a budget remainder under the plan amount is not done while the goal wants it", async t => {
  const w = await start(t, behind({ deadline: inMinutes(3000) }));
  await w.p.dca.journal.change(state => { state.mandates.m1 = { spent: "2500000", paper: "0", buys: 3, guaranteedOut: "0", nextEligibleAt: 0 }; });
  assert.equal((await w.p.dca.report()).state, "ready");
  w.autoMine(w.p);
  assert.equal(w.done(await w.p.tick()).amountIn, "500000");
});

/** The first purchase reverted in a block that is not final: it can still turn into a success. */
async function heldRevert(t, amount) {
  const w = await start(t, behind({ amount: `"${amount}"`, deadline: inMinutes(3000) }, { confirm: "verified" }));
  w.autoMine(w.p, { success: false, finalized: false });
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.refundPending, tick.amountIn], ["reverted", true, "1000000"]);
  delete w.p.hooks.paid;
  return { w, tick };
}

test("a held revert that covers the rest of the goal is waited for, and a late success reaches it", async t => {
  const { w, tick } = await heldRevert(t, "1000000");
  assert.equal(w.skipped(await next(w)), "goal_held");
  const report = await w.p.dca.report();
  assert.deepEqual([report.state, report.goal.progress, report.goal.remaining, report.goal.held, report.goal.need, report.goal.next.amountIn],
    ["waiting", "0", "1000000", "1000000", "0", "0"]);
  w.mine(tick.userOpHash);
  assert.equal(w.skipped(await next(w)), "goal_reached");
  assert.deepEqual([w.wallet.pays.length, (await w.journal()).mandates.m1.spent], [1, "1000000"]);
});

test("a held revert that turns final frees the rest of the goal", async t => {
  const { w, tick } = await heldRevert(t, "1000000");
  w.mine(tick.userOpHash, { success: false });
  w.later(61 * MINUTE);
  w.autoMine(w.p);
  assert.equal(w.done(await w.p.tick()).amountIn, "1000000");
  assert.equal((await w.journal()).mandates.m1.spent, "1000000");
});

test("beside a held revert only the rest of the goal is bought", async t => {
  const { w } = await heldRevert(t, "1500000");
  w.later(61 * MINUTE);
  w.autoMine(w.p);
  assert.equal(w.done(await w.p.tick()).amountIn, "500000");
});
