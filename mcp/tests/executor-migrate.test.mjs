// The one-time move of dca.json into executor.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { AMOUNT, goalYaml, TOOLS, world } from "./fixtures/executor.mjs";

const op = n => `0x${String(n).repeat(64)}`;
const tick = (at, outcome, patch = {}) => ({ at, mandateId: "m1", mode: "enforce", amountIn: "100", outcome,
  userOpHash: op(at % 10), paymentHash: "ab".repeat(32), minimumOut: "7", ...patch });
const account = { spent: "500", paper: "9", buys: 5, guaranteedOut: "35", nextEligibleAt: 4_000_000_000_000 };
const old = patch => ({ version: 1, paused: {}, failures: 0, mandates: { m1: account },
  ticks: [tick(1, "bought", { txHash: op(9) }), tick(2, "reverted", { refundPending: true }), tick(3, "open")], ...patch });
/** What the old journal stored for the mandate with the default goal. */
const FINGERPRINT = "5f2d93a53c4c9772072ba962e66430283db2a80430e91706dfe01bb09f7f3948";
const exists = path => access(path).then(() => true, () => false);

/** A stopped world with an old journal, and the old mandate file as the operator moved it. */
async function before(t, journal, mandate) {
  const w = await world(t, { start: false, mandate });
  await mkdir(w.state_dir, { recursive: true });
  const file = `${w.state_dir}/dca.json`;
  await writeFile(file, typeof journal === "string" ? journal : JSON.stringify(journal));
  return { w, file, migrated: `${file}.migrated` };
}

test("sums, slots, the series, pauses and operations move once", async t => {
  const { w, file, migrated } = await before(t, old({ failures: 2, paused: { agent: 11 }, safe: op(4).slice(0, 42), plan: { amountIn: "100", intervalMinutes: 60, budget: "900" } }), {});
  const text = await readFile(file, "utf8");
  const process = await w.start();
  const journal = await w.journal();
  assert.deepEqual(journal.accounts.m1, account);
  assert.deepEqual([journal.mandates.dca.failures, journal.mandates.dca.paused.client, journal.safe], [2, 11, op(4).slice(0, 42)]);
  assert.deepEqual(journal.operations.map(item => [item.requestId, item.name, item.state, item.refundPending]),
    [["legacy:1", "dca", "bought", undefined], ["legacy:2", "dca", "reverted", true], ["legacy:3", "dca", "open", undefined]]);
  assert.deepEqual([await exists(file), await readFile(migrated, "utf8")], [false, text]);
  const status = await process.status();
  assert.deepEqual([status.spent, status.reserved, status.blockedBy.requestId], ["500", "200", "legacy:3"]);
  await writeFile(file, JSON.stringify(old({ mandates: {} })));
  process.kill();
  await w.start();
  assert.deepEqual((await w.journal()).accounts.m1, account);
  assert.equal(await exists(file), false);
});

test("a crash before the rename only renames", async t => {
  const { w, file, migrated } = await before(t, old(), {});
  const first = await w.start();
  first.kill();
  await rename(migrated, file);
  const done = await readFile(w.journalFile, "utf8");
  await w.start();
  assert.deepEqual([await readFile(w.journalFile, "utf8"), await exists(file)], [done, false]);
});

const series = (count, mandate) => old({ ticks: [], price: { count, since: 5, mandate } });
const goal = { goal: goalYaml() };

test("a price pause that is in force becomes the pause of the client", async t => {
  const { w } = await before(t, series(3, FINGERPRINT), goal);
  const process = await w.start();
  assert.deepEqual((await process.status()).paused, ["client"]);
  assert.match((await process.status()).pauseReason, /price/);
});

for (const [name, journal, mandate] of [
  ["a short series", series(2, FINGERPRINT), goal],
  ["a series under another mandate", series(3, "0".repeat(64)), goal],
]) {
  test(`${name} does not pause`, async t => {
    const { w } = await before(t, journal, mandate);
    assert.deepEqual((await (await w.start()).status()).paused, []);
  });
}

test("a series whose old mandate cannot be read pauses", async t => {
  const { w } = await before(t, series(1, "0".repeat(64)), null);
  const process = await w.start();
  assert.deepEqual((await process.status()).paused, ["client"]);
  assert.match((await process.status()).pauseReason, /old mandate/);
});

test("an old journal that cannot be read stops swaps and is kept", async t => {
  const { w, file } = await before(t, "{", {});
  const process = await w.start();
  const status = await process.status();
  assert.equal(status.error, "migration_failed");
  assert.equal(w.refused(await process.executor.swap("dca", { requestId: "x", expectedRevision: status.revision, amountIn: AMOUNT }, TOOLS)), "state_unreadable");
  assert.deepEqual([await readFile(file, "utf8"), await exists(w.journalFile)], ["{", false]);
});

test("a migrated journal without its successor stops swaps", async t => {
  const { w, file, migrated } = await before(t, old(), {});
  await rename(file, migrated);
  const process = await w.start();
  const status = await process.status();
  assert.equal(status.error, "state_unreadable");
  assert.equal(w.refused(await process.executor.swap("dca", { requestId: "x", expectedRevision: status.revision, amountIn: AMOUNT }, TOOLS)), "state_unreadable");
  assert.equal(await exists(w.journalFile), false);
});

test("a process without the spend lock moves nothing", async t => {
  const { w, file } = await before(t, old(), {});
  const holder = await w.boot();
  await w.start();
  assert.ok(holder.guard.spendEnabled());
  assert.deepEqual([await exists(file), await exists(w.journalFile)], [true, false]);
});
