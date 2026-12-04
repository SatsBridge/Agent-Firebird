import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createGuard } from "../dist/policy/guard.js";
import { history } from "../dist/policy/snapshot.js";
import { policyPaths } from "../dist/policy/paths.js";
import { VaultClient } from "../dist/vault/client.js";
import { HASH, fakeEngine, fakePhoenixd, policyDir } from "./fixtures/policy.mjs";
import { backend, calls, receipt } from "./fixtures/vault.mjs";

const spend = { tool: "pay_invoice", kind: "spend", args: { invoice: "lntb1" }, tools: [] };
async function setup(t, { mode, phoenixd = fakePhoenixd(), vault } = {}) {
  const paths = await policyDir(t, mode);
  const engine = fakeEngine();
  const guard = await createGuard({ engine, phoenixd, vault, config: paths.config, stateDir: paths.state });
  t.after(() => guard.close());
  return { ...paths, engine, phoenixd, guard };
}

test("a read runs on allow, is refused on deny and runs anyway when observed", async t => {
  const { engine, guard } = await setup(t);
  const read = () => guard.run({ tool: "get_info", kind: "read", args: {}, tools: [] }, async ({ authorize }) => { await authorize(); return 1; });
  assert.equal(await read(), 1);
  engine.answer = { ...engine.answer, decision: "deny", code: "unknown_tool" };
  await assert.rejects(read(), { code: "unknown_tool" });
  engine.answer = { ...engine.answer, mode: "observe" };
  assert.equal(await read(), 1);
  assert.deepEqual(engine.records, []);
});

test("a write is recorded around the call and holds nothing; observe names the chain", async t => {
  const { engine, guard } = await setup(t, { mode: "observe" });
  engine.answer = { ...engine.answer, mode: "observe", cost_sat: 0 };
  const write = work => guard.run({ tool: "create_invoice", kind: "write", args: {}, tools: [] }, work);
  await write(async () => ({}));
  await assert.rejects(write(async () => { throw new Error("boom"); }), /boom/);
  assert.equal(engine.calls[0].snapshot.node_chain, "testnet3");
  assert.deepEqual(engine.records.map(r => r.status ?? r.kind), ["intent", "succeeded", "intent", "failed"]);
  engine.answer = { ...engine.answer, decision: "deny", code: "engine_error", mode: "enforce" };
  await assert.rejects(write(async () => ({})), { code: "engine_error" });
});

test("an observed retry does not touch the hold of an earlier call", async t => {
  const { engine, guard, holds, phoenixd } = await setup(t, { mode: "observe" });
  phoenixd.state.outcome = "unknown";
  const send = () => guard.run(spend, ({ args }) => phoenixd.payInvoice(args.invoice));
  engine.answer = { ...engine.answer, mode: "observe" };
  await assert.rejects(send(), /unknown/i);
  engine.answer = { ...engine.answer, decision: "deny", code: "duplicate_hash" };
  phoenixd.state.outcome = "failed";
  await assert.rejects(send(), /fail/i);
  assert.deepEqual((await holds()).map(h => h.status), ["unknown"]);
});

test("a holds file that stops being writable leaves the result and the hold", async t => {
  const { guard, state, holds } = await setup(t);
  const errors = t.mock.method(console, "error", () => {});
  const result = await guard.run(spend, async () => {
    await writeFile(`${state}/holds.json`, "broken");
    return {};
  });
  assert.deepEqual(result, {});
  assert.match(errors.mock.calls[0].arguments[0], /hold could not be updated/);
  await assert.rejects(holds());
});

test("state that cannot be restored at start is reported, and get_policy leaves the sums out", async t => {
  const paths = await policyDir(t, "paper");
  await mkdir(paths.state);
  await writeFile(`${paths.state}/holds.json`, "broken");
  await writeFile(`${paths.state}/paper-holds.json`, "broken");
  const errors = t.mock.method(console, "error", () => {});
  const guard = await createGuard({ engine: fakeEngine(), phoenixd: fakePhoenixd(), config: paths.config, stateDir: paths.state });
  t.after(() => guard.close());
  assert.match(errors.mock.calls[0].arguments[0], /could not be restored/);
  const policy = await guard.describe();
  assert.equal(policy.mode, "paper");
  assert.equal(policy.spent, undefined);
});

test("the history is read page by page, and a history without end is an error", async () => {
  let id = 0;
  const pages = max => ({ listOutgoing: async () => id < max ? [{ paymentId: String(id++) }] : [] });
  assert.equal((await history(pages(3))).length, 3);
  await assert.rejects(history(pages(Infinity)), /too long/);
});

test("the paths come from the environment, with the image defaults", () => {
  assert.deepEqual(policyPaths({}), { binary: "/usr/local/bin/policygate", config: "/etc/firebird/policygate.yaml", stateDir: "/data/policy" });
  assert.deepEqual(policyPaths({ POLICYGATE_BIN: "a", POLICY_CONFIG: "b", POLICY_STATE_DIR: "c" }), { binary: "a", config: "b", stateDir: "c" });
});

test("policy-holds lists and releases only while no process can spend", { timeout: 20_000 }, async t => {
  const paths = await policyDir(t);
  await mkdir(paths.state);
  await writeFile(`${paths.config}.control`, "{}");
  const hold = { paymentHash: HASH, tool: "pay_invoice", session: "x", decisionId: "d", sat: 7, status: "unknown", at: Date.now() };
  await writeFile(`${paths.state}/holds.json`, JSON.stringify({ holds: [hold] }));
  const env = { ...process.env, POLICY_CONFIG: paths.config, POLICY_STATE_DIR: paths.state,
    POLICYGATE_BIN: fileURLToPath(new URL("fixtures/policygate-stub.mjs", import.meta.url)) };
  const cli = (...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../dist/policy/holds-cli.js", import.meta.url)), ...args], { env })
    .then(out => ({ code: 0, ...out }), error => error);
  assert.equal(JSON.parse((await cli("list")).stdout)[0].sat, 7);
  assert.equal((await cli("drop")).code, 2);
  const phoenixd = fakePhoenixd();
  const guard = await createGuard({ engine: fakeEngine(), phoenixd, config: paths.config, stateDir: paths.state });
  assert.match((await cli("release", HASH)).stderr, /Stop the mcp service/);
  guard.close();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.match((await cli("release", HASH)).stdout, /Released 7 sat/);
  assert.deepEqual(await paths.holds(), []);
  assert.match(await readFile(`${paths.config}.log`, "utf8"), /released/);
  assert.equal((await cli("release", HASH)).code, 1);
});

async function vaultSetup(t) {
  const server = await backend();
  const dataDir = await mkdtemp(`${tmpdir()}/firebird-vault-`);
  const client = new VaultClient(server.phoenixd, { base: server.base, rpc: `${server.base}/rpc`, dataDir, maxFeeSat: 100, timeoutMs: 5000, loginTimeoutMs: 5000 });
  t.after(async () => { client.close(); await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { ...server, client, dataDir };
}

test("commit checks the gate before the signature and the payment, and traces the decision", async t => {
  const { client, state, dataDir } = await vaultSetup(t);
  const prepared = await client.prepare(calls);
  const before = client.peek(`0x${prepared.accAbstOpK1}`);
  assert.equal(before.feeSat, prepared.feeSat);
  assert.deepEqual([before.paid, before.attempted], [false, false]);
  const refuse = at => { let count = 0; return async () => { if (++count === at) throw new Error("switched"); }; };
  await assert.rejects(client.commit(prepared.accAbstOpK1, 0, { authorize: refuse(1) }), /switched|failed/i);
  assert.equal(state.signs, 1);
  await assert.rejects(client.commit(prepared.accAbstOpK1, 0, { authorize: refuse(2) }), /switched|failed/i);
  assert.deepEqual([state.signs, state.payments], [2, 0]);
  state.receiptRows = [receipt(prepared.userOpHash)];
  assert.equal((await client.commit(prepared.accAbstOpK1, 0, { decisionId: "abc1" })).status, "committed");
  const log = (await readFile(`${dataDir}/audit.jsonl`, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(log.filter(r => r.decision_id === "abc1").map(r => r.type), ["commit.intent", "commit.payment_intent", "commit.paid", "commit.receipt"]);
  assert.throws(() => client.peek(prepared.accAbstOpK1), /already completed/);
  assert.throws(() => client.peek("ff".repeat(32)), /Unknown prepared operation/);
});

test("commit without a vault says so instead of a policy code", async t => {
  const { guard, engine } = await setup(t);
  await assert.rejects(guard.run({ tool: "commit", kind: "spend", args: { accAbstOpK1: HASH }, tools: [] }, async () => assert.fail()), /vault is not configured/);
  assert.equal(engine.calls.length, 0);
});
