// The DCA journal: what was bought, what is reserved, and the pauses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { close, committed, Journal, mandateOf, resolve } from "../dist/strategy/journal.js";

async function journal(t) {
  const dir = await mkdtemp(`${tmpdir()}/firebird-journal-`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { file: `${dir}/policy/dca.json`, journal: new Journal(`${dir}/policy/dca.json`, async () => {}) };
}
const op = n => `0x${n.toString(16).padStart(64, "0")}`;
let serial = 0;
const tick = (patch = {}) => ({ at: ++serial, mandateId: "m1", mode: "enforce", amountIn: "100", outcome: "open",
  userOpHash: op(serial), minimumOut: "7", ...patch });
const add = (state, patch) => { const next = tick(patch); state.ticks.push(next); return next; };

test("an absent journal is empty", async t => {
  const { journal: file } = await journal(t);
  assert.deepEqual(await file.read(), { version: 1, paused: {}, failures: 0, mandates: {}, ticks: [] });
});

test("parallel changes lose nothing, and the file is private", async t => {
  const { file, journal: log } = await journal(t);
  await Promise.all(Array.from({ length: 20 }, () => log.change(state => { add(state, { outcome: "refused" }); })));
  assert.equal((await log.read()).ticks.length, 20);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

for (const [name, text] of [["a damaged file", "{"], ["an unknown version", JSON.stringify({ version: 2, paused: {}, failures: 0, mandates: {}, ticks: [] })]]) {
  test(`${name} is not read and not written over`, async t => {
    const { file, journal: log } = await journal(t);
    await log.change(() => {});
    await writeFile(file, text);
    await assert.rejects(log.read());
    await assert.rejects(log.change(state => { state.paused.agent = 1; }));
    assert.equal(await readFile(file, "utf8"), text);
  });
}

test("an edit that fails writes nothing, and the next one runs", async t => {
  const { journal: log } = await journal(t);
  await assert.rejects(log.change(state => { state.failures = 2; throw new Error("no"); }), /no/);
  assert.equal(await log.change(state => state.failures), 0);
});

test("a purchase is spent and counted; a reservation is committed until the tick closes", async t => {
  const { journal: log } = await journal(t);
  await log.change(state => {
    const open = add(state);
    assert.equal(committed(state, "m1"), 100n);
    close(state, open, "bought", { txHash: op(1) });
    assert.deepEqual({ ...mandateOf(state, "m1") }, { spent: "100", paper: "0", buys: 1, guaranteedOut: "7", nextEligibleAt: 0 });
    assert.equal(open.txHash, op(1));
    assert.equal(committed(state, "m1"), 100n);
    assert.equal(committed(state, "m2"), 0n);
  });
});

test("a paper tick counts only on paper", async t => {
  const { journal: log } = await journal(t);
  await log.change(state => {
    const open = add(state, { mode: "paper" });
    assert.equal(committed(state, "m1"), 0n);
    close(state, open, "paper");
    assert.deepEqual([mandateOf(state, "m1").paper, mandateOf(state, "m1").spent, mandateOf(state, "m1").buys], ["100", "0", 0]);
  });
});

test("three reverts or failed payments in a row pause, and a purchase starts over", async t => {
  const { journal: log } = await journal(t);
  await log.change(state => {
    close(state, add(state), "reverted");
    close(state, add(state), "not_bought", { code: "payment_failed" });
    close(state, add(state), "bought");
    assert.deepEqual([state.failures, state.paused], [0, {}]);
    close(state, add(state), "not_bought", { code: "never_paid" });
    close(state, add(state), "refused");
    close(state, add(state), "reverted");
    close(state, add(state), "reverted");
    assert.deepEqual([state.failures, state.paused], [2, {}]);
    const third = add(state);
    close(state, third, "not_bought", { code: "payment_failed" });
    assert.deepEqual(state.paused, { failures: third.at });
  });
});

test("a held revert that succeeds in the end is bought, and the pause stays", async t => {
  const { journal: log } = await journal(t);
  await log.change(state => {
    const held = add(state);
    close(state, held, "reverted", { refundPending: true });
    assert.equal(committed(state, "m1"), 100n);
    state.paused.failures = 9;
    close(state, held, "bought");
    assert.deepEqual([held.outcome, held.refundPending, mandateOf(state, "m1").spent, mandateOf(state, "m1").buys, state.failures],
      ["bought", undefined, "100", 1, 0]);
    assert.deepEqual(state.paused, { failures: 9 });
    assert.equal(committed(state, "m1"), 100n);
  });
});

test("a closed tick is not closed again", async t => {
  const { journal: log } = await journal(t);
  await log.change(state => {
    for (const outcome of ["bought", "reverted", "refused", "not_bought", "paper"]) {
      const done = add(state);
      close(state, done, outcome);
      assert.throws(() => close(state, done, "bought"), /closed/);
    }
  });
});

test("an unknown tick keeps its reservation until a person resolves it", async t => {
  const { journal: log } = await journal(t);
  await log.change(state => {
    const stuck = add(state);
    close(state, stuck, "unknown");
    assert.equal(committed(state, "m1"), 100n);
    assert.throws(() => close(state, stuck, "reverted"), /closed/);
    assert.throws(() => resolve(state, op(0), "failed"), /unknown/);
    assert.equal(resolve(state, stuck.userOpHash.toUpperCase().replace("0X", "0x"), "failed"), stuck);
    assert.deepEqual([stuck.outcome, stuck.code, committed(state, "m1"), state.failures], ["not_bought", "resolved", 0n, 0]);
    assert.throws(() => resolve(state, stuck.userOpHash, "bought"), /unknown/);
    const other = add(state);
    close(state, other, "unknown");
    resolve(state, other.userOpHash, "bought");
    assert.deepEqual([other.outcome, mandateOf(state, "m1").spent], ["bought", "100"]);
  });
});

test("a new mandate id starts at zero, and the old ticks stay", async t => {
  const { journal: log } = await journal(t);
  await log.change(state => { close(state, add(state), "bought"); });
  await log.change(state => {
    assert.equal(mandateOf(state, "m2").spent, "0");
    assert.equal(committed(state, "m2"), 0n);
    assert.equal(state.ticks.length, 1);
  });
});

test("old closed ticks are cut; an open one, a held revert and the sums stay", async t => {
  const { journal: log } = await journal(t);
  await log.change(state => {
    close(state, add(state, { amountIn: "5" }), "reverted", { refundPending: true });
    add(state, { amountIn: "11" });
    close(state, add(state, { amountIn: "13" }), "unknown");
    close(state, add(state), "bought");
  });
  for (let i = 0; i < 250; i++) await log.change(state => { close(state, add(state), "refused"); });
  const state = await log.read();
  assert.equal(state.ticks.length, 203);
  assert.deepEqual(state.ticks.slice(0, 3).map(item => item.amountIn), ["5", "11", "13"]);
  assert.equal(committed(state, "m1"), 129n);
});
