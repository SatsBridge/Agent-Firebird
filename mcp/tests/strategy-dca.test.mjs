// The DCA tick, its recovery and its controls, over the real vault client and guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { eventLog } from "./fixtures/chain.mjs";
import { MINIMUM, MINUTE, PLAN, world } from "./fixtures/dca.mjs";
import { receipt, safeAddress } from "./fixtures/vault.mjs";

const HOUR = 60 * MINUTE;
const refusal = code => error => error.code === code;

test("a tick buys: one signature of the operation, one payment, and the slot is taken", async t => {
  const w = await world(t);
  w.autoMine(w.p);
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.mode, tick.amountIn, tick.minimumOut, tick.feeSat, tick.paymentStarted],
    ["bought", "enforce", "1000000", MINIMUM, 10, true]);
  assert.match(tick.txHash, /^0x(ef){32}$/);
  assert.deepEqual([w.wallet.signs.length, w.wallet.pays.length], [1, 1]);
  const journal = await w.journal();
  assert.deepEqual([journal.mandates.m1.spent, journal.mandates.m1.buys, journal.mandates.m1.guaranteedOut], ["1000000", 1, MINIMUM]);
  assert.ok(journal.safe);
  assert.equal(w.skipped(await w.p.tick()), "too_early");
  w.later(HOUR);
  w.autoMine(w.p);
  assert.equal(w.done(await w.p.tick()).outcome, "bought");
  assert.equal(w.wallet.pays.length, 2);
});

const crashes = [
  ["during prepare", p => p.crashAt("decode"), { pays: 0, ticks: 0 }],
  ["before the signature", p => p.crashAt("sign"), { pays: 0, ticks: 1 }],
  ["after payment started", p => p.crashAt("pay"), { pays: 0, ticks: 1 }],
  ["inside the payment", p => p.crashAt("paid"), { pays: 1, ticks: 1 }],
  ["waiting for the receipt", p => new Promise(reached => { p.vault.backendReceipts = () => { p.hooks.dead = true; reached(); return new Promise(() => {}); }; }), { pays: 1, ticks: 1 }],
];
for (const [name, crash, expected] of crashes) {
  test(`a crash ${name} buys at most once`, async t => {
    const w = await world(t, { mandate: { min_interval_minutes: 1 }, plan: { ...PLAN, intervalMinutes: 1 } });
    const reached = crash(w.p);
    void w.p.tick();
    await reached;
    w.p.kill();
    w.later(2 * MINUTE);
    const next = await w.start();
    if (expected.ticks === 0) {
      w.autoMine(next);
      assert.equal(w.done(await next.tick()).outcome, "bought");
      assert.equal(w.wallet.pays.length, 1);
      return;
    }
    assert.equal(w.skipped(await next.tick()), "open_tick");
    assert.deepEqual([w.wallet.pays.length, (await w.journal()).ticks.length], [expected.pays, 1]);
    const [open] = (await w.journal()).ticks;
    w.later(HOUR);
    if (expected.pays) {
      w.mine(open.userOpHash);
      const result = await next.tick();
      assert.equal(result.settled[0].outcome, "bought");
      assert.equal(w.wallet.pays.length, 2, "the next slot buys again, after the first is known");
    } else if (open.paymentStarted) {
      assert.equal(w.skipped(await next.tick()), "open_tick");
      assert.equal(w.wallet.pays.length, 0);
    } else {
      w.autoMine(next);
      const result = await next.tick();
      assert.deepEqual([result.settled[0].outcome, result.settled[0].code, w.done(result).outcome], ["not_bought", "never_paid", "bought"]);
      assert.equal(w.wallet.pays.length, 1);
    }
  });
}

test("after a failed payment the batch cannot be committed by hand, and nothing is bought unseen", async t => {
  const w = await world(t);
  w.wallet.payResult = "failed";
  const failed = w.done(await w.p.tick());
  assert.deepEqual([failed.outcome, failed.code, w.wallet.pays.length], ["not_bought", "payment_failed", 1]);
  const files = () => Promise.all(["holds.json", "evm-holds.json"].map(name => readFile(`${w.dir}/state/${name}`, "utf8").catch(() => "")));
  const before = await files();
  const intents = w.p.engine.records.length;
  w.wallet.payResult = "succeeded";
  const k1 = await peekKey(w);
  await assert.rejects(w.p.guard.run({ tool: "commit", kind: "spend", args: { accAbstOpK1: k1, waitMs: 0 }, tools: [] },
    () => w.p.vault.commit(k1, 0)), /strategy/);
  await assert.rejects(w.p.vault.commit(k1, 0), /strategy/);
  await assert.rejects(w.p.vault.commit(k1, 0, { owner: "strategy" }), /strategy/);
  assert.deepEqual([await files(), w.p.engine.records.length, w.wallet.signs.length, w.wallet.pays.length], [before, intents, 1, 1]);
  w.later(HOUR);
  w.autoMine(w.p);
  assert.equal(w.done(await w.p.tick()).outcome, "bought");
  assert.equal((await w.journal()).mandates.m1.spent, "1000000");
});

/** The commit identifier of the operation that the last tick prepared. */
async function peekKey(w) {
  return w.server.state.lastPrepared.accAbstOpK1.replace(/^0x/, "");
}

test("a commit by hand does not join the run of a tick", async t => {
  const w = await world(t);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let reached;
  const signing = new Promise(resolve => { reached = resolve; });
  w.p.hooks.sign = () => { reached(); return held; };
  w.autoMine(w.p);
  const ticking = w.p.tick();
  await signing;
  await assert.rejects(w.p.vault.commit(await peekKey(w), 0), /strategy/);
  release();
  assert.equal(w.done(await ticking).outcome, "bought");
  assert.equal(w.wallet.pays.length, 1);
});

test("two ticks at once and ten in a row pay once", async t => {
  const w = await world(t);
  w.autoMine(w.p);
  const both = await Promise.all([w.p.tick(), w.p.tick()]);
  assert.deepEqual(both.map(result => result.status).sort(), ["done", "skipped"]);
  assert.equal(both.find(result => result.status === "skipped").reason, "busy");
  for (let i = 0; i < 10; i++) assert.equal(w.skipped(await w.p.tick()), "too_early");
  assert.equal(w.wallet.pays.length, 1);
});

/** A tick that paid its fee and has no receipt yet. */
async function paid(t, options) {
  const w = await world(t, options);
  const tick = w.done(await w.p.tick());
  assert.equal(tick.outcome, "open");
  w.later(HOUR);
  return { w, tick };
}
const settle = async w => { const result = await w.p.tick(); return { result, tick: (await w.journal()).ticks[0] }; };

test("a verified, final success is bought", async t => {
  const { w, tick } = await paid(t);
  w.mine(tick.userOpHash);
  const { result } = await settle(w);
  assert.deepEqual([result.settled[0].outcome, (await w.journal()).mandates.m1.buys], ["bought", 1]);
  assert.equal(w.wallet.signs.length, 2, "the settled tick is not signed again; the second signature is the next purchase");
});

test("a verified, final revert gives the budget back", async t => {
  const { w, tick } = await paid(t);
  w.mine(tick.userOpHash, { success: false });
  const { tick: closed } = await settle(w);
  assert.deepEqual([closed.outcome, closed.refundPending], ["reverted", undefined]);
  const journal = await w.journal();
  assert.deepEqual([journal.mandates.m1.spent, journal.failures], ["0", 1]);
});

for (const [name, arrange] of [
  ["without a receipt", () => {}],
  ["with the wallet down", w => { w.wallet.down = true; }],
  ["with receipts that cannot be asked for", (w, tick) => {
    w.mine(tick.userOpHash);
    w.p.hooks.decide = tool => { w.p.engine.answer.decision = tool === "get_receipts" ? "deny" : "allow"; };
  }],
  ["with a receipt that Helios does not have", (w, tick) => { w.mine(tick.userOpHash); w.state.chain.receipts.clear(); }],
  ["with a receipt out of the window", (w, tick) => { w.mine(tick.userOpHash); w.state.chain.head = 10_000; w.state.chain.finalized = 9000; }],
  ["with a final receipt that does not match", (w, tick) => w.mine(tick.userOpHash, { differs: true })],
  ["with a receipt that is not final", (w, tick) => w.mine(tick.userOpHash, { finalized: false })],
  ["with a fee that is still pending", (w, tick) => w.wallet.status.set(tick.paymentHash, { status: "pending" })],
  ["with a fee unknown after the payment started", (w, tick) => w.wallet.status.delete(tick.paymentHash)],
]) {
  test(`a tick ${name} stays open and nothing new is bought`, async t => {
    const { w, tick } = await paid(t);
    arrange(w, tick);
    const { result, tick: same } = await settle(w);
    assert.deepEqual([w.skipped(result), same.outcome, result.settled], ["open_tick", "open", []]);
    assert.equal(w.wallet.pays.length, 1);
  });
}

test("a tick open for a day is unknown, keeps its budget and pauses", async t => {
  const { w } = await paid(t);
  w.later(22 * HOUR);
  assert.equal(w.skipped(await w.p.tick()), "open_tick");
  w.later(HOUR);
  const { result, tick } = await settle(w);
  assert.deepEqual([tick.outcome, result.settled[0].outcome, w.skipped(result)], ["unknown", "unknown", "open_tick"]);
  const report = await w.p.dca.report();
  assert.deepEqual([report.state, report.paused, report.reserved], ["paused", ["unknown"], "1000000"]);
  await assert.rejects(w.p.dca.set(PLAN), refusal("open_tick"));
});

test("a failed fee is not bought, and the budget is free", async t => {
  const { w, tick } = await paid(t);
  w.wallet.status.set(tick.paymentHash, { status: "failed" });
  const { result } = await settle(w);
  assert.deepEqual([result.settled[0].outcome, result.settled[0].code], ["not_bought", "payment_failed"]);
});

/** Signed, never paid: the pause arrives during the signature. */
async function signedOnly(t) {
  const w = await world(t);
  w.p.hooks.sign = async () => { await w.p.dca.pause(); };
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, tick.paymentStarted, w.wallet.signs.length, w.wallet.pays.length], ["open", "paused", undefined, 1, 0]);
  delete w.p.hooks.sign;
  await w.p.dca.resume();
  return { w, tick };
}

test("an unpaid fee is given up after 35 minutes, not before", async t => {
  const { w } = await signedOnly(t);
  w.later(34 * MINUTE);
  assert.equal((await settle(w)).tick.outcome, "open");
  w.later(MINUTE);
  const { tick } = await settle(w);
  assert.deepEqual([tick.outcome, tick.code, (await w.journal()).failures], ["not_bought", "never_paid", 0]);
});

for (const confirm of ["finalized", "verified"]) {
  test(`with confirm ${confirm} a revert that is not final keeps its budget until it is`, async t => {
    const { w, tick } = await paid(t, { mandate: { confirm, total_budget: '"1000000"' }, plan: { ...PLAN, budget: "1000000" } });
    w.mine(tick.userOpHash, { success: false, finalized: false });
    const { result, tick: held } = await settle(w);
    assert.equal(w.skipped(result), confirm === "finalized" ? "open_tick" : "budget");
    assert.deepEqual([held.outcome, held.refundPending], confirm === "finalized" ? ["open", undefined] : ["reverted", true]);
    assert.equal((await w.p.dca.report()).reserved, "1000000");
    w.mine(tick.userOpHash, { success: false });
    w.autoMine(w.p);
    const after = await w.p.tick();
    assert.equal(after.status, "done", JSON.stringify(after));
    assert.equal(w.wallet.pays.length, 2);
    assert.equal((await w.journal()).ticks[0].refundPending, undefined);
  });
}

test("with confirm verified the next purchase does not wait for finality of a revert", async t => {
  const { w, tick } = await paid(t, { mandate: { confirm: "verified" } });
  w.mine(tick.userOpHash, { success: false, finalized: false });
  const next = w.done(await w.p.tick());
  assert.deepEqual([(await w.journal()).ticks[0].outcome, w.wallet.pays.length, next.outcome], ["reverted", 2, "open"]);
});

test("a revert that was not final and succeeds in the end is bought and spent", async t => {
  const { w, tick } = await paid(t, { mandate: { confirm: "verified", total_budget: '"1000000"' }, plan: { ...PLAN, budget: "1000000" } });
  w.mine(tick.userOpHash, { success: false, finalized: false });
  assert.equal((await settle(w)).tick.outcome, "reverted");
  w.mine(tick.userOpHash, { success: true, finalized: false });
  assert.equal((await settle(w)).tick.refundPending, true);
  w.mine(tick.userOpHash);
  const { result, tick: bought } = await settle(w);
  assert.deepEqual([bought.outcome, bought.refundPending, w.skipped(result), result.settled[0].outcome], ["bought", undefined, "budget", "bought"]);
  const report = await w.p.dca.report();
  assert.deepEqual([report.spent, report.reserved, report.remaining, report.buys, report.state], ["1000000", "0", "0", 1, "done"]);
});

test("a mandate of another id settles an old tick only when it is final", async t => {
  const { w, tick } = await paid(t, { mandate: { confirm: "verified" } });
  await w.mandate({ id: "m2", confirm: "verified" });
  w.mine(tick.userOpHash, { finalized: false });
  assert.equal(w.skipped((await settle(w)).result), "open_tick");
});

test("each reason to skip is named, and a skip records only the time", async t => {
  const w = await world(t, { plan: null });
  const skip = async () => w.skipped(await w.p.tick());
  assert.equal(await skip(), "no_plan");
  await w.p.dca.set(PLAN);
  await rm(`${w.mandateDir}/dca.yaml`);
  assert.equal(await skip(), "off");
  await writeFile(`${w.mandateDir}/dca.yaml`, "{");
  assert.equal(await skip(), "mandate_invalid");
  await w.mandate({ enabled: false });
  assert.equal(await skip(), "disabled");
  await w.mandate({ valid_until: '"2001-01-01T00:00:00Z"' });
  assert.equal(await skip(), "expired");
  await w.mandate({ max_amount: '"999999"' });
  assert.equal(await skip(), "plan_outside_mandate");
  await w.mandate();
  await w.p.dca.pause();
  assert.equal(await skip(), "paused");
  await w.p.dca.resume();
  await w.p.dca.set({ ...PLAN, budget: "1000000" });
  w.autoMine(w.p);
  assert.equal(w.done(await w.p.tick()).outcome, "bought");
  w.later(HOUR);
  assert.equal(await skip(), "budget");
  const journal = await w.journal();
  assert.deepEqual([journal.ticks.length, journal.lastTickAt >= Date.now() + HOUR - MINUTE, w.wallet.pays.length], [1, true, 1]);
});

test("a process without the spend lock neither ticks nor writes", async t => {
  const w = await world(t);
  const second = await w.start();
  const before = await readFile(w.journalFile, "utf8");
  assert.equal(w.skipped(await second.tick()), "spend_lock");
  await assert.rejects(second.dca.set(PLAN), refusal("spend_lock"));
  await assert.rejects(second.dca.pause(), refusal("spend_lock"));
  await assert.rejects(second.dca.resume(), refusal("spend_lock"));
  assert.equal(await readFile(w.journalFile, "utf8"), before);
});

test("a damaged journal buys nothing and is not written over", async t => {
  const w = await world(t);
  await writeFile(w.journalFile, "{");
  assert.equal(w.skipped(await w.p.tick()), "state_unreadable");
  await assert.rejects(w.p.dca.set(PLAN), refusal("state_unreadable"));
  await assert.rejects(w.p.dca.pause(), refusal("state_unreadable"));
  await assert.rejects(w.p.dca.resume(), refusal("state_unreadable"));
  assert.deepEqual([(await w.p.dca.report()).error, await readFile(w.journalFile, "utf8"), w.wallet.logins], ["state_unreadable", "{", 0]);
});

test("three failed purchases pause until resume, which starts the count over", async t => {
  const w = await world(t);
  w.wallet.payResult = "failed";
  for (let i = 0; i < 3; i++) { w.done(await w.p.tick()); w.later(HOUR); }
  assert.equal(w.skipped(await w.p.tick()), "paused");
  assert.deepEqual((await w.p.dca.report()).paused, ["failures"]);
  await w.p.dca.resume();
  assert.deepEqual([(await w.journal()).failures, (await w.journal()).paused], [0, {}]);
});

test("a plan outside the mandate is refused; a new one keeps the slot and the spend", async t => {
  const w = await world(t);
  await assert.rejects(w.p.dca.set({ ...PLAN, intervalMinutes: 1 }), refusal("interval_below_mandate"));
  await assert.rejects(w.p.dca.set({ ...PLAN, amountIn: "1000001" }), refusal("amount_above_mandate"));
  await assert.rejects(w.p.dca.set({ ...PLAN, budget: "3000001" }), refusal("budget_above_mandate"));
  await assert.rejects(w.p.dca.set({ ...PLAN, amountIn: "x" }));
  w.autoMine(w.p);
  w.done(await w.p.tick());
  const before = (await w.journal()).mandates.m1;
  const report = await w.p.dca.set({ ...PLAN, amountIn: "500000" });
  assert.deepEqual([(await w.journal()).mandates.m1, report.state, report.plan.amountIn], [before, "waiting", "500000"]);
  assert.equal(w.skipped(await w.p.tick()), "too_early");
});

test("without a mandate no plan is set", async t => {
  const w = await world(t, { plan: null, mandate: null });
  await assert.rejects(w.p.dca.set(PLAN), refusal("mandate_off"));
  await writeFile(`${w.mandateDir}/dca.yaml`, "{");
  await assert.rejects(w.p.dca.set(PLAN), refusal("mandate_invalid"));
});

test("during a tick the plan cannot change, and an open tick keeps it", async t => {
  const w = await world(t);
  let refused;
  w.p.hooks.sign = async () => { refused = await w.p.dca.set(PLAN).catch(error => error.code); };
  assert.equal(w.done(await w.p.tick()).outcome, "open");
  assert.equal(refused, "tick_in_progress");
  await assert.rejects(w.p.dca.set(PLAN), refusal("open_tick"));
});

const meanwhile = [
  ["a pause", w => w.p.dca.pause(), "paused"],
  ["a disabled mandate", w => w.mandate({ enabled: false }), "disabled"],
  ["a new mandate id", w => w.mandate({ id: "m2" }), "mandate_changed"],
  ["another pair", w => w.mandate({ token_out: '"0x1111111111111111111111111111111111111111"' }), "mandate_changed"],
  ["a higher rate", w => w.mandate({ min_rate: '{in: "1000000", out: "30000000000000"}' }), "rate_below_mandate"],
  ["a smaller amount", w => w.mandate({ max_amount: '"999999"' }), "plan_outside_mandate"],
  ["a removed mandate", w => rm(`${w.mandateDir}/dca.yaml`), "off"],
];
for (const [name, change, code] of meanwhile) {
  test(`${name} during prepare: no signature and no payment`, async t => {
    const w = await world(t);
    w.p.hooks.decode = () => change(w);
    const tick = w.done(await w.p.tick());
    assert.deepEqual([tick.outcome, tick.code, w.wallet.signs.length, w.wallet.pays.length], ["refused", code, 0, 0]);
    const journal = await w.journal();
    assert.ok(journal.mandates.m1.nextEligibleAt > Date.now());
    assert.equal(journal.ticks.length, 1);
  });

  test(`${name} while the commit is judged: no signature and no payment`, async t => {
    const w = await world(t);
    w.p.hooks.decide = async tool => { if (tool === "commit") await change(w); };
    const tick = w.done(await w.p.tick());
    assert.deepEqual([tick.outcome, tick.code, w.wallet.signs.length, w.wallet.pays.length], ["refused", code, 0, 0]);
    assert.equal((await w.journal()).ticks[0].refundPending, undefined);
  });

  test(`${name} during the signature: no payment`, async t => {
    const w = await world(t);
    w.p.hooks.sign = () => change(w);
    const tick = w.done(await w.p.tick());
    assert.deepEqual([tick.outcome, tick.code, w.wallet.signs.length, w.wallet.pays.length], ["open", code, 1, 0]);
  });
}

test("a quote below the rate of the mandate signs nothing, and the slot stays taken", async t => {
  const w = await world(t, { mandate: { min_rate: '{in: "1000000", out: "21000000000000"}' } });
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, tick.minimumOut, w.wallet.signs.length, w.wallet.pays.length], ["refused", "rate_below_mandate", MINIMUM, 0, 0]);
  assert.equal(w.skipped(await w.p.tick()), "too_early");
});

test("a refusal of the policy is recorded with its code; no money moves", async t => {
  const w = await world(t);
  w.p.hooks.decide = tool => { w.p.engine.answer.decision = tool === "commit" ? "deny" : "allow"; w.p.engine.answer.code = "daily_budget"; w.p.engine.answer.reason = "spent"; };
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, tick.reason_data, w.wallet.signs.length], ["refused", "daily_budget", "spent", 0]);
  w.later(HOUR);
  w.p.hooks.decide = () => { w.p.engine.answer.decision = "deny"; };
  const early = w.done(await w.p.tick());
  assert.deepEqual([early.outcome, early.code, early.userOpHash], ["refused", "daily_budget", undefined]);
});

test("an approval that cannot be asked refuses the tick before a signature", async t => {
  const w = await world(t);
  w.p.hooks.decide = tool => Object.assign(w.p.engine.answer, tool === "commit" ? { decision: "ask", approval: { digest: "a".repeat(64), question: "?" } } : { decision: "allow" });
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, w.wallet.signs.length], ["refused", "approval_unavailable", 0]);
});

test("a backend failure in prepare is a refusal without a reason from outside", async t => {
  const w = await world(t);
  w.state.responseStatus = 500;
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, tick.reason_data], ["refused", "prepare_failed", "Vault HTTP request failed."]);
  w.later(HOUR);
  w.state.responseStatus = 200;
  w.p.hooks.decode = () => { throw new Error("secret"); };
  assert.equal(w.done(await w.p.tick()).reason_data, "Request failed.");
});

test("when payment started cannot be written, nothing is paid", async t => {
  const w = await world(t);
  const change = w.p.dca.journal.change.bind(w.p.dca.journal);
  w.p.dca.journal.change = edit => change(state => {
    const value = edit(state);
    if (state.ticks.at(-1)?.paymentStarted) throw new Error("disk full");
    return value;
  });
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.paymentStarted, w.wallet.signs.length, w.wallet.pays.length], ["open", undefined, 1, 0]);
});

const PAPER = text => text.replace("commit: {kind: spend, max_fee_sat: 100}", "commit: {kind: spend, max_fee_sat: 100, mode: paper}");
async function paperWorld(t) {
  const w = await world(t, { plan: { ...PLAN, budget: "2000000" } });
  await w.policy(PAPER);
  return w;
}

test("a paper tick closes at once: nothing is signed or paid, and the paper budget ends", async t => {
  const w = await paperWorld(t);
  for (let i = 0; i < 2; i++) {
    const tick = w.done(await w.p.tick());
    assert.deepEqual([tick.outcome, tick.mode], ["paper", "paper"]);
    w.later(HOUR);
  }
  assert.equal(w.skipped(await w.p.tick()), "budget");
  const report = await w.p.dca.report();
  assert.deepEqual([report.state, report.paperSpent, report.spent, report.reserved, report.buys, w.wallet.signs.length], ["done", "2000000", "0", "0", 0, 0]);
});

test("a global paper mode records a paper tick without a quote", async t => {
  const w = await world(t, { mode: "paper" });
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.userOpHash, w.wallet.logins], ["paper", undefined, 0]);
  assert.equal((await w.journal()).mandates.m1.paper, "1000000");
});

test("a paper tick left open by a crash neither buys nor blocks after enforce", async t => {
  const w = await paperWorld(t);
  const reached = w.p.crashAt("decide", tool => tool === "commit");
  void w.p.tick();
  await reached;
  w.p.kill();
  await w.policy(text => text.replace(", mode: paper}", "}"));
  const next = await w.start();
  assert.equal(w.skipped(await next.tick()), "too_early");
  assert.deepEqual([(await w.journal()).ticks[0].outcome, (await w.journal()).mandates.m1?.paper], ["paper", "0"]);
  w.later(HOUR);
  w.autoMine(next);
  assert.equal(w.done(await next.tick()).outcome, "bought");
  assert.equal(w.wallet.pays.length, 1);
});

test("a switch to enforce inside a paper tick signs nothing", async t => {
  const w = await paperWorld(t);
  w.p.hooks.decode = () => w.policy(text => text.replace(", mode: paper}", "}"));
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, w.wallet.signs.length, w.wallet.pays.length], ["refused", "mode_changed", 0, 0]);
});

test("a switch to paper inside a tick moves it to the paper count", async t => {
  const w = await world(t);
  w.p.hooks.decode = () => w.policy(PAPER);
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.mode, w.wallet.signs.length], ["paper", "paper", 0]);
  const { mandates } = await w.journal();
  assert.deepEqual([mandates.m1.paper, mandates.m1.spent], ["1000000", "0"]);
});

test("a switch to paper during the signature pays nothing", async t => {
  const w = await world(t);
  w.p.hooks.sign = () => w.policy(PAPER);
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, w.wallet.pays.length], ["open", "mode_changed", 0]);
});

test("settling held reverts while old ticks are cut never closes another tick", async t => {
  const w = await world(t);
  const op = n => `0x${String(n).repeat(64)}`;
  const tx = n => `0x${String(n + 3).repeat(64)}`;
  const tick = (n, patch) => ({ at: w.now() - 1000 + n, mandateId: "m1", mode: "enforce", amountIn: "1000000", outcome: "reverted",
    userOpHash: op(n), paymentHash: op(n).slice(2), paymentStarted: true, refundPending: true, ...patch });
  const open = tick(3, { outcome: "open" });
  delete open.refundPending;
  await w.p.dca.journal.change(state => {
    state.ticks.push(tick(1), ...Array.from({ length: 200 }, (_, i) => ({ at: i, mandateId: "m0", mode: "enforce", amountIn: "1", outcome: "refused" })), tick(2), open);
  });
  w.state.receiptRows = [1, 2].map(n => {
    const row = receipt(op(n), false);
    row.receipt.receipt.transactionHash = tx(n);
    w.state.chain.receipts.set(tx(n), eventLog({ userOpHash: op(n), sender: safeAddress, success: false }));
    return row;
  });
  w.wallet.status.set(open.paymentHash, { status: "pending" });
  assert.equal(w.skipped(await w.p.tick()), "open_tick");
  const { ticks } = await w.journal();
  assert.deepEqual(ticks.filter(item => item.mandateId === "m1").map(item => [item.userOpHash, item.outcome, item.refundPending]).slice(-2),
    [[op(2), "reverted", undefined], [op(3), "open", undefined]]);
  assert.equal((await w.p.dca.report()).reserved, "1000000");
});

test("a pause that is stored before the payment is marked as started stops it", async t => {
  const w = await world(t);
  const read = w.p.dca.journal.read.bind(w.p.dca.journal);
  let armed = false;
  w.p.hooks.signed = () => { armed = true; };
  w.p.dca.journal.read = async () => {
    const state = await read();
    if (armed) { armed = false; await w.p.dca.pause(); }
    return state;
  };
  const tick = w.done(await w.p.tick());
  assert.deepEqual([tick.outcome, tick.code, tick.paymentStarted, w.wallet.signs.length, w.wallet.pays.length], ["open", "paused", undefined, 1, 0]);
});
