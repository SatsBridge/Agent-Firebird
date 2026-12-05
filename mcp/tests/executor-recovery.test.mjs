// Crashes, reconciliation, pauses and the word of a person.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AMOUNT, MINUTE, TOOLS, world } from "./fixtures/executor.mjs";

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const only = async w => (await w.journal()).operations[0];

test("a crash in preparing is aborted by sync: nothing was signed", async t => {
  const w = await world(t);
  const reached = w.p.crashAt("decode");
  const request = await w.p.request();
  void w.p.executor.swap("dca", request, TOOLS);
  await reached;
  w.p.kill();
  const next = await w.start();
  assert.equal(w.operation(await next.executor.swap("dca", request, TOOLS)).state, "preparing");
  assert.equal(w.refused(await next.swap()), "open_operation");
  assert.deepEqual((await next.sync()).settled.map(item => item.state), ["aborted"]);
  const status = await next.status();
  assert.deepEqual([status.reserved, status.blockedBy], ["0", undefined]);
  assert.equal(w.refused(await next.swap()), "too_early");
});

const crashes = [
  ["before the signature", p => p.crashAt("sign"), 0],
  ["after payment started", p => p.crashAt("pay"), 0],
  ["inside the payment", p => p.crashAt("paid"), 1],
];
for (const [name, crash, pays] of crashes) {
  test(`a crash ${name} is reconciled without a new signature`, async t => {
    const w = await world(t);
    const reached = crash(w.p);
    const request = await w.p.request();
    void w.p.executor.swap("dca", request, TOOLS);
    await reached;
    w.p.kill();
    const next = await w.start();
    const signs = w.wallet.signs.length;
    assert.equal(w.operation(await next.executor.swap("dca", request, TOOLS)).state, "open");
    assert.deepEqual((await next.sync()).settled, []);
    const { userOpHash, paymentStarted } = await only(w);
    w.later(HOUR);
    if (pays) w.mine(userOpHash);
    const [settled] = (await next.sync()).settled;
    if (pays) assert.equal(settled.state, "bought");
    else if (paymentStarted) assert.equal(settled, undefined);
    else assert.deepEqual([settled.state, settled.code], ["not_bought", "never_paid"]);
    assert.deepEqual([w.wallet.signs.length, w.wallet.pays.length], [signs, pays]);
  });
}

test("a day without an answer is unknown, and blocks until a person resolves it", { timeout: 30_000 }, async t => {
  const w = await world(t);
  const open = w.operation(await w.p.swap());
  w.later(DAY);
  const [unknown] = (await w.p.sync()).settled;
  assert.equal(unknown.state, "unknown");
  assert.equal(w.refused(await w.p.swap()), "open_operation");
  assert.deepEqual((await w.p.status()).paused, ["unknown"]);
  await w.p.executor.resume("dca", true);
  assert.equal((await only(w)).state, "unknown");
  await w.p.guard.close();

  await writeFile(`${w.config}.control`, "{}");
  const env = { ...process.env, POLICY_CONFIG: w.config, POLICY_STATE_DIR: w.state_dir, VAULT_DATA_DIR: `${w.dir}/vault`,
    POLICYGATE_BIN: fileURLToPath(new URL("fixtures/policygate-stub.mjs", import.meta.url)) };
  const script = fileURLToPath(new URL("../dist/executor/resolve-cli.js", import.meta.url));
  const cli = (...args) => promisify(execFile)(process.execPath, [script, ...args], { env })
    .then(out => ({ code: 0, ...out }), error => error);
  for (const args of [[], [open.userOpHash, "bought"], [open.userOpHash, "maybe", "why"], ["0x12", "failed", "why"]]) {
    const result = await cli(...args);
    assert.deepEqual([result.code, /Usage: executor-resolve/.test(result.stderr)], [2, true], JSON.stringify(args));
  }
  const missing = await cli(`0x${"99".repeat(32)}`, "failed", "no");
  assert.deepEqual([missing.code, /No unknown operation/.test(missing.stderr)], [1, true]);
  const done = await cli(open.userOpHash, "bought", "seen", "on chain");
  assert.equal(done.code, 0, done.stderr);
  const journal = await w.journal();
  assert.deepEqual([journal.operations[0].state, journal.operations[0].code, journal.accounts.m1.spent], ["bought", "resolved", AMOUNT]);
  const audit = (await readFile(`${w.dir}/vault/audit.jsonl`, "utf8")).trim().split("\n").map(line => JSON.parse(line)).at(-1);
  assert.deepEqual([audit.type, audit.userOpHash, audit.verdict, audit.reason], ["executor.resolve", open.userOpHash, "bought", "seen on chain"]);
});

/** One swap whose fee payment fails, then the next slot. */
async function failed(w) {
  w.wallet.payResult = "failed";
  const operation = w.operation(await w.p.swap());
  assert.deepEqual([operation.state, operation.code], ["not_bought", "payment_failed"]);
  w.later(HOUR);
}

test("three failures in a row pause the mandate, and only full lifts that", async t => {
  const w = await world(t);
  for (let i = 0; i < 3; i++) await failed(w);
  assert.deepEqual((await w.p.status()).paused, ["failures"]);
  await w.mandate({ id: "m9" });
  assert.equal(w.refused(await w.p.swap()), "paused");
  await w.p.executor.pause("dca");
  await w.p.executor.resume("dca", false);
  assert.deepEqual((await w.p.status()).paused, ["failures"]);
  await w.p.executor.resume("dca", true);
  assert.deepEqual((await w.p.status()).paused, []);
  assert.equal((await w.journal()).mandates.dca.failures, 0);
});

test("reconciling one operation again does not count its failure twice", async t => {
  const w = await world(t);
  w.autoMine(w.p, { success: false, finalized: false });
  await w.mandate({ confirm: "verified" });
  const reverted = w.operation(await w.p.swap());
  assert.deepEqual([reverted.state, reverted.refundPending], ["reverted", true]);
  for (let i = 0; i < 3; i++) await w.p.sync();
  assert.equal((await w.journal()).mandates.dca.failures, 1);
  w.mine(reverted.userOpHash, { success: false });
  assert.equal((await w.p.sync()).settled[0].refundPending, undefined);
  await w.p.sync();
  assert.equal((await w.journal()).mandates.dca.failures, 1);
});

test("a damaged executor journal stops swaps, stays as it is, and leaves a spend by hand", async t => {
  const w = await world(t);
  w.autoMine(w.p);
  w.operation(await w.p.swap());
  await writeFile(w.journalFile, "{");
  const next = await (async () => { w.p.kill(); return w.start(); })();
  const status = await next.status();
  assert.equal(status.error, "state_unreadable");
  assert.equal(w.refused(await next.executor.swap("dca", { requestId: "x", expectedRevision: status.revision, amountIn: AMOUNT }, TOOLS)), "state_unreadable");
  assert.equal(await readFile(w.journalFile, "utf8"), "{");
  const paid = await next.guard.run({ tool: "pay_invoice", kind: "spend", args: { invoice: "lnbc1" }, tools: [] }, async () => ({ ok: true }));
  assert.deepEqual(paid, { ok: true });
});
