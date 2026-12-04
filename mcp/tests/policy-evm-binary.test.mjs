// The real policygate, server and vault against a fake lnurl2evm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "../dist/server.js";
import { createGuard } from "../dist/policy/guard.js";
import { PagEngine } from "../dist/policy/engine.js";
import { VaultClient } from "../dist/vault/client.js";
import { binary, skip } from "./fixtures/binary.mjs";
import { connect } from "./fixtures/mcp.mjs";
import { connectModern } from "./fixtures/modern.mjs";
import { policyDir } from "./fixtures/policy.mjs";
import { backend, calls as deployCalls, factory, paymentHash, receipt } from "./fixtures/vault.mjs";
import { RUNTIME } from "./fixtures/chain.mjs";
import { PaymentFailedError } from "../dist/phoenixd/client.js";

const TO = "0x1111111111111111111111111111111111111111";
const STRANGER = "0x9999999999999999999999999999999999999999";
const send = (amount, to = TO) => ({ calls: [{ op: "transfer", asset: "native", to, amount }] });
const DEFAULT = "../policygate.yaml";

async function start(t, edit = policy => policy.replace("recipients: []", `recipients: ["${TO}"]`)) {
  const paths = await policyDir(t);
  const policy = await readFile(new URL(DEFAULT, import.meta.url), "utf8");
  await writeFile(paths.config, edit(policy.replace("/data/policy/audit.jsonl", `${paths.state}/audit.jsonl`)));
  const server = await backend();
  const phoenixd = { ...server.phoenixd, listOutgoing: async () => [] };
  const dataDir = await mkdtemp(`${tmpdir()}/firebird-vault-`);
  const vault = new VaultClient(phoenixd, { base: server.base, rpc: `${server.base}/rpc`, dataDir, maxFeeSat: 100, timeoutMs: 5000, loginTimeoutMs: 5000 });
  const guard = await createGuard({ engine: new PagEngine({ binary, config: paths.config }), phoenixd, vault, config: paths.config, stateDir: paths.state });
  const { call } = await connect(t, () => createServer(phoenixd, vault, guard));
  t.after(async () => { guard.close(); vault.close(); await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const ok = async (name, args) => { const result = await call(name, args); assert.equal(result.error, false, `${name}: ${result.text}`); return JSON.parse(result.text); };
  const refused = async (name, args) => { const result = await call(name, args); assert.equal(result.error, true, result.text); return JSON.parse(result.text).code; };
  const prepares = () => server.state.requests.filter(request => request.url === "/prepare").length;
  const commit = async plan => {
    server.state.paymentStatus = { status: "none" };
    server.state.receiptRows = [receipt(plan.userOpHash)];
    return ok("commit", { accAbstOpK1: plan.accAbstOpK1, waitMs: 0 });
  };
  const modern = () => connectModern(t, () => createServer(phoenixd, vault, guard));
  return { ...paths, ...server, call, ok, refused, prepares, commit, modern };
}

test("the default policy allows no batch, and nothing reaches the backend", { skip }, async t => {
  const { refused, state } = await start(t, policy => policy);
  assert.equal(await refused("prepare_batch", send("1")), "recipient_not_allowed");
  assert.deepEqual([state.requests.length, state.signs, state.payments], [0, 0, 0]);
});

const holds = async state => JSON.parse(await readFile(`${state}/evm-holds.json`, "utf8")).holds;

test("the policy engine accepts the get_receipts filters", { skip }, async t => {
  const { ok } = await start(t);
  assert.deepEqual(await ok("get_receipts", { userOpHash: `0x${"dd".repeat(32)}`, limit: 1 }), { receipts: [], omitted: 0 });
});

test("a listed transfer is prepared, committed, held and replayed without a difference", { skip }, async t => {
  const { ok, refused, prepares, commit, state: server, dir } = await start(t);
  const state = `${dir}/state`;
  assert.equal(await refused("prepare_batch", send("1", STRANGER)), "recipient_not_allowed");
  assert.equal(await refused("prepare_batch", { calls: [{ to: STRANGER, value: "0", data: "0xdeadbeef" }] }), "raw_disabled");
  assert.equal(prepares(), 0);
  const plan = await ok("prepare_batch", send("1000"));
  assert.deepEqual(plan.calls, [{ to: TO, value: "1000", data: "0x" }]);
  assert.equal((await commit(plan)).status, "committed");
  assert.equal(server.payments, 1);
  assert.deepEqual((await holds(state)).map(hold => [hold.operation, hold.spend]), [[plan.userOpHash.toLowerCase(), { native: "1000" }]]);
  assert.deepEqual((await ok("get_policy")).evm.spent, { native: "1000" });
  const log = `${state}/audit.jsonl`;
  assert.match(await readFile(log, "utf8"), /"data_sha256"/);
  assert.doesNotMatch(await readFile(log, "utf8"), /"data":"0x/);
  const replay = JSON.parse(execFileSync(binary, ["replay", "--log", log]).toString());
  assert.deepEqual([replay.replayed, replay.mismatches, replay.unverifiable], [4, [], []]);
});

test("a policy tightened after prepare stops the signature and the payment", { skip }, async t => {
  const { ok, refused, state: server, config, dir } = await start(t);
  const plan = await ok("prepare_batch", send("1000"));
  await writeFile(config, (await readFile(config, "utf8")).replace(`recipients: ["${TO}"]`, "recipients: []"));
  const signs = server.signs;
  assert.equal(await refused("commit", { accAbstOpK1: plan.accAbstOpK1, waitMs: 0 }), "recipient_not_allowed");
  assert.deepEqual([server.signs, server.payments], [signs, 0]);
  await assert.rejects(holds(`${dir}/state`), { code: "ENOENT" });
});

test("two commits at once cannot pass the daily budget of an asset", { skip }, async t => {
  const { ok, call, state: server, dir } = await start(t, policy => policy
    .replace("recipients: []", `recipients: ["${TO}"]`).replace('max_daily: "3000000000000000"', 'max_daily: "1500000000000000"'));
  const first = await ok("prepare_batch", send("1000000000000000"));
  const second = await ok("prepare_batch", send("999999999999999"));
  server.paymentStatus = { status: "none" };
  const results = await Promise.all([first, second].map(plan => call("commit", { accAbstOpK1: plan.accAbstOpK1, waitMs: 0 })));
  const refused = results.filter(result => result.error);
  assert.equal(refused.length, 1, results.map(result => result.text).join("\n"));
  assert.equal(JSON.parse(refused[0].text).code, "asset_daily_budget");
  assert.equal((await holds(`${dir}/state`)).length, 1);
});

test("a batch above ask_above is committed only after the user agreed", { skip }, async t => {
  const { ok, modern, state: server, dir } = await start(t, policy => policy
    .replace("recipients: []", `recipients: ["${TO}"]`).replace('max_daily: "3000000000000000"', 'max_daily: "3000000000000000", ask_above: "999"'));
  const plan = await ok("prepare_batch", send("1000"));
  const { call, reply } = await modern();
  server.paymentStatus = { status: "none" };
  server.receiptRows = [receipt(plan.userOpHash)];
  const args = { accAbstOpK1: plan.accAbstOpK1, waitMs: 0 };
  const signs = server.signs;
  const question = await call("commit", args);
  assert.match(question.asked.message, new RegExp(`1\\. send 1000 of native to ${TO}\nBatch fee: `));
  assert.deepEqual([server.signs, server.payments], [signs, 0]);
  const done = await reply("commit", args, question);
  assert.equal(done.error, false, done.text);
  assert.equal(JSON.parse(done.text).status, "committed");
  assert.equal(server.payments, 1);
  assert.equal((await holds(`${dir}/state`)).length, 1);
  const log = `${dir}/state/audit.jsonl`;
  assert.match(await readFile(log, "utf8"), /"approval":"granted"/);
  const replay = JSON.parse(execFileSync(binary, ["replay", "--log", log]).toString());
  assert.deepEqual([replay.mismatches, replay.unverifiable], [[], []]);
});

for (const [name, edit] of [["enforce", policy => policy], ["observe", policy => policy.replace(/^(\s*)mode: enforce/m, "$1mode: observe")]]) {
  test(`${name} cannot pass a changed Safe; the reservation of an unsigned commit is released, a signed one stays`, { skip }, async t => {
    const { ok, call, state: server, dir } = await start(t, policy => edit(policy.replace("recipients: []", `recipients: ["${TO}"]`)));
    const plan = await ok("prepare_batch", send("1000"));
    const commit = () => call("commit", { accAbstOpK1: plan.accAbstOpK1, waitMs: 0 });
    server.chain.threshold = 1n;
    const refused = await commit();
    assert.equal(refused.error, true);
    assert.match(refused.text, /safe_state_mismatch: threshold/);
    assert.deepEqual([server.signs, server.payments], [1, 0]);
    assert.deepEqual(await holds(`${dir}/state`), []);
    server.chain.threshold = 2n;
    server.payError = new PaymentFailedError("refused", paymentHash);
    assert.match((await commit()).text, /payment_failed/);
    const reserved = await holds(`${dir}/state`);
    assert.equal(reserved.length, 1);
    server.chain.age = 600;
    // Under enforce the policy refuses first: a stale head gives no balances.
    assert.match((await commit()).text, name === "observe" ? /evm_state_stale/ : /snapshot_missing/);
    assert.deepEqual((await holds(`${dir}/state`)).map(hold => hold.operation), reserved.map(hold => hold.operation));
    assert.deepEqual([server.signs, server.payments], [2, 1]);
  });
}

test("a batch that the Safe cannot cover is neither prepared after a login nor paid", { skip }, async t => {
  const { ok, refused, prepares, state: server, dir } = await start(t);
  server.chain.balance = 999n;
  // Without a login there is no Safe to read: nothing is signed for a balance.
  const plan = await ok("prepare_batch", send("1000"));
  const signs = server.signs;
  const reached = prepares();
  assert.equal(await refused("prepare_batch", send("1000")), "insufficient_balance");
  assert.equal(await refused("commit", { accAbstOpK1: plan.accAbstOpK1, waitMs: 0 }), "insufficient_balance");
  server.chain.balance = 500n;
  assert.equal(await refused("prepare_batch", { calls: [...send("300").calls, ...send("300").calls] }), "insufficient_balance");
  assert.deepEqual([server.signs, server.payments, prepares()], [signs, 0, reached]);
  await assert.rejects(holds(`${dir}/state`), { code: "ENOENT" });
  const replay = JSON.parse(execFileSync(binary, ["replay", "--log", `${dir}/state/audit.jsonl`]).toString());
  assert.deepEqual([replay.mismatches, replay.unverifiable], [[], []]);
});

test("a token balance bounds the sum of the transfers", { skip }, async t => {
  const token = "0x7777777777777777777777777777777777777777";
  const { ok, refused, state: server } = await start(t, policy => policy
    .replace("recipients: []", `recipients: ["${TO}"]`).replace("    assets:\n", `    assets:\n      "${token}": {max_batch: "100", max_daily: "100"}\n`));
  const move = amount => ({ op: "transfer", asset: token, to: TO, amount });
  server.chain.tokens.set(token, 10n);
  await ok("vault_status", {});
  await ok("prepare_batch", { calls: [move("10")] });
  assert.equal(await refused("prepare_batch", { calls: [move("6"), move("5")] }), "insufficient_balance");
  server.chain.tokens.delete(token);
  assert.equal(await refused("prepare_batch", { calls: [move("1")] }), "snapshot_missing");
});

for (const mode of ["enforce", "observe"]) {
  test(`${mode}: a balance that cannot be read is ${mode === "enforce" ? "refused" : "passed"}`, { skip }, async t => {
    const { ok, call, state: server } = await start(t, policy => policy
      .replace("recipients: []", `recipients: ["${TO}"]`).replace(/^(\s*)mode: enforce/m, `$1mode: ${mode}`));
    const plan = await ok("prepare_batch", send("1000"));
    server.chain.fail.add("eth_getBalance");
    server.paymentStatus = { status: "none" };
    server.receiptRows = [receipt(plan.userOpHash)];
    const result = await call("commit", { accAbstOpK1: plan.accAbstOpK1, waitMs: 0 });
    if (mode === "observe") assert.equal(JSON.parse(result.text).status, "committed", result.text);
    else {
      assert.equal(JSON.parse(result.text).code, "snapshot_missing", result.text);
      assert.deepEqual([server.signs, server.payments], [1, 0]);
    }
  });
}

test("deploy_vault deploys under the default policy, which lists no recipient, and replays", { skip }, async t => {
  const { ok, call, refused, state: server, dir } = await start(t, policy => policy);
  // The same call through prepare_batch pays an address that is not listed.
  assert.equal(await refused("prepare_batch", { calls: deployCalls }), "recipient_not_allowed");
  const deployed = await call("deploy_vault", { waitMs: 0 });
  assert.equal(deployed.error, true);
  assert.match(deployed.text, /already deployed/);
  assert.deepEqual([server.signs, server.payments], [1, 0]);
  server.chain.code = "0x";
  server.operationPatch = factory;
  assert.equal((await ok("deploy_vault", { waitMs: 0 })).status, "pending");
  assert.deepEqual([server.signs, server.payments], [2, 1]);
  server.chain.code = RUNTIME;
  server.receiptRows = [receipt(server.lastPrepared.userOpHash)];
  const done = await ok("deploy_vault", { waitMs: 0 });
  assert.deepEqual([done.status, done.deployed, server.payments], ["committed", true, 1]);
  const policy = await ok("get_policy");
  assert.deepEqual(policy.evm.spent, {});
  const log = `${dir}/state/audit.jsonl`;
  const replay = JSON.parse(execFileSync(binary, ["replay", "--log", log]).toString());
  assert.deepEqual([replay.mismatches, replay.unverifiable], [[], []]);
});

test("deploy_vault refuses a fee over its own max_fee_sat before it signs", { skip }, async t => {
  const { refused, state: server } = await start(t, policy => policy.replace("deploy_vault: {kind: spend, max_fee_sat: 100}", "deploy_vault: {kind: spend, max_fee_sat: 5}"));
  server.chain.code = "0x";
  server.operationPatch = factory;
  assert.equal(await refused("deploy_vault", { waitMs: 0 }), "max_fee");
  assert.deepEqual([server.signs, server.payments], [1, 0]);
});
