import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { decodeFunctionData, erc20Abi } from "viem";
import { createServer } from "../dist/server.js";
import { createGuard } from "../dist/policy/guard.js";
import { connect } from "./fixtures/mcp.mjs";
import { HASH, fakeEngine, fakePhoenixd, openGuard, policyDir } from "./fixtures/policy.mjs";

const TO = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const SAFE = "0x3333333333333333333333333333333333333333";
const OP = `0x${"aa".repeat(32)}`;
const OTHER = `0x${"bb".repeat(32)}`;
const GAS = { call_gas_limit: "1", verification_gas_limit: "2", pre_verification_gas: "3", max_fee_per_gas: "5",
  max_priority_fee_per_gas: "4", paymaster_verification_gas_limit: "6", paymaster_post_op_gas_limit: "7" };
const CALLS = [{ to: TO, value: "100", data: "0x" }];
const TOOLS = ["commit", "prepare_batch"];
const commit = { tool: "commit", kind: "spend", args: { accAbstOpK1: HASH, waitMs: 0 }, tools: TOOLS };
const prepare = { tool: "prepare_batch", kind: "write", args: { calls: CALLS }, tools: TOOLS };

async function prepareServer(t) {
  const seen = [];
  const guard = { ...openGuard, run: (call, work) => { seen.push(call.args); return openGuard.run(call, work); } };
  const vault = { prepare: async calls => ({ calls }) };
  const { call } = await connect(t, () => createServer({}, vault, guard));
  return { seen, call };
}

test("prepare_batch turns a transfer into the wire call before the policy sees it", async t => {
  const { seen, call } = await prepareServer(t);
  const wire = { to: TO, value: "7", data: "0x" };
  const result = await call("prepare_batch", { calls: [
    { op: "transfer", asset: "native", to: TO, amount: "100" },
    { op: "transfer", asset: TOKEN, to: TO, amount: "250" },
    wire,
  ] });
  assert.equal(result.error, false, result.text);
  const [native, token, raw] = seen[0].calls;
  assert.deepEqual(native, { to: TO, value: "100", data: "0x" });
  assert.deepEqual([token.to, token.value], [TOKEN, "0"]);
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: token.data }), { functionName: "transfer", args: [TO, 250n] });
  assert.equal(token.data.length, 2 + 2 * (4 + 64));
  assert.deepEqual(raw, wire);
  assert.deepEqual(JSON.parse(result.text).calls, seen[0].calls);
});

for (const [name, patch] of [["asset", { asset: "usdc" }], ["amount", { amount: "1.5" }], ["negative amount", { amount: "-1" }],
  ["huge amount", { amount: (2n ** 256n).toString() }], ["recipient", { to: "bob" }], ["extra field", { data: "0x" }], ["operation", { op: "approve" }]]) {
  test(`prepare_batch refuses a transfer with a bad ${name}`, async t => {
    const { seen, call } = await prepareServer(t);
    const result = await call("prepare_batch", { calls: [{ op: "transfer", asset: "native", to: TO, amount: "1", ...patch }] });
    assert.equal(result.error, true);
    assert.equal(seen.length, 0);
  });
}

function fakeVault() {
  const batches = new Map();
  const add = (k1, userOpHash, paymentHash = HASH) => batches.set(k1, { feeSat: 10, paymentHash, paid: false, attempted: false,
    signed: false, safe: SAFE, userOpHash, calls: CALLS, gas: GAS });
  add(HASH, OP);
  return { batches, add, batch: batches.get(HASH), requireOwner: () => {}, peek: k1 => {
    const batch = batches.get(k1);
    if (!batch) throw new Error("gone");
    return { ...batch };
  } };
}
const allowed = spend => ({ decision: "allow", mode: "enforce", code: "", matched_by: "", reason: "ok", cost_sat: 16, ...(spend ? { evm_spend: spend } : {}) });

async function setup(t, { mode, paths, tokensFile } = {}) {
  paths ??= await policyDir(t, mode);
  const engine = fakeEngine(), phoenixd = fakePhoenixd(), vault = fakeVault();
  engine.answer = allowed({ native: "100" });
  const guard = await createGuard({ engine, phoenixd, vault, config: paths.config, stateDir: paths.state, tokensFile });
  t.after(() => guard.close());
  const ledger = async (file = "evm-holds.json") => {
    try { return JSON.parse(await readFile(`${paths.state}/${file}`, "utf8")).holds; } catch { return []; }
  };
  const signing = () => async () => { vault.batch.signed = true; vault.batch.attempted = true; vault.batch.paid = true; return { status: "committed" }; };
  const spentSeen = async () => {
    await guard.run(prepare, async () => ({}));
    return engine.calls.at(-1).snapshot.evm.spent;
  };
  return { ...paths, paths, engine, phoenixd, vault, guard, ledger, signing, spentSeen };
}

test("prepare_batch sends what was spent, also in enforce, and reserves nothing", async t => {
  const { engine, guard, ledger } = await setup(t);
  await guard.run(prepare, async () => ({}));
  assert.deepEqual(engine.calls[0].snapshot.evm, { spent: {} });
  assert.deepEqual(await ledger(), []);
});

test("commit sends the Safe, the operation, its calls and gas", async t => {
  const { engine, guard, signing } = await setup(t);
  await guard.run(commit, signing());
  assert.deepEqual(engine.calls[0].snapshot.evm, { safe: SAFE, operation: OP, calls: CALLS, gas: GAS, spent: {} });
});

test("the permission is on disk before the signature, and a repeat does not count it twice", async t => {
  const { engine, guard, ledger, vault, state, spentSeen, phoenixd } = await setup(t);
  await guard.run(commit, async () => {
    const [hold] = await ledger();
    assert.deepEqual([hold.operation, hold.spend], [OP, { native: "100" }]);
    vault.batch.signed = true; vault.batch.attempted = true;
    return { status: "payment_unknown" };
  });
  assert.equal((await stat(`${state}/evm-holds.json`)).mode & 0o777, 0o600);
  await guard.run(commit, async () => ({ status: "payment_unknown" }));
  assert.deepEqual(engine.calls[1].snapshot.evm.spent, {}, "its own operation does not count");
  assert.equal((await ledger()).length, 1);
  assert.deepEqual(await spentSeen(), { native: "100" });
  phoenixd.state.outgoing = { status: "succeeded", sentSat: 11, routingFeeSat: 1 };
  engine.answer = allowed();
  await guard.run(commit, async () => ({ status: "committed" }));
  assert.equal((await ledger()).length, 1);
});

test("sums of other operations add up by asset", async t => {
  const { guard, vault, engine, spentSeen } = await setup(t);
  const second = "ee".repeat(32);
  vault.add(second, OTHER, "ef".repeat(32));
  const sign = k1 => async () => { vault.batches.get(k1).signed = true; return { status: "pending" }; };
  engine.answer = allowed({ native: "100", [TOKEN]: "5" });
  await guard.run(commit, sign(HASH));
  engine.answer = allowed({ native: "9007199254740993" });
  await guard.run({ ...commit, args: { accAbstOpK1: second } }, sign(second));
  assert.deepEqual(engine.calls.at(-1).snapshot.evm.spent, { native: "100", [TOKEN]: "5" });
  assert.deepEqual(await spentSeen(), { native: "9007199254741093", [TOKEN]: "5" });
});

test("two commits at once: the second one sees the first permission", async t => {
  const { guard, vault, engine } = await setup(t);
  const second = "ee".repeat(32);
  vault.add(second, OTHER, "ef".repeat(32));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const work = k1 => async () => { vault.batches.get(k1).signed = true; await gate; return { status: "pending" }; };
  const both = [guard.run(commit, work(HASH)), guard.run({ ...commit, args: { accAbstOpK1: second } }, work(second))];
  while (engine.calls.length < 2) await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all(both);
  assert.deepEqual(engine.calls[1].snapshot.evm.spent, { native: "100" });
});

test("a permission is released only if no signature was requested", async t => {
  const { guard, vault, ledger } = await setup(t);
  await assert.rejects(guard.run(commit, async () => { throw new Error("expired"); }), /expired/);
  assert.deepEqual(await ledger(), []);
  await guard.run(commit, async () => ({ status: "payment_unknown" }));
  assert.deepEqual(await ledger(), []);
  await assert.rejects(guard.run(commit, async () => { vault.batch.signed = true; throw new Error("signer lost"); }), /signer lost/);
  assert.equal((await ledger()).length, 1);
  await guard.run(commit, async () => ({ status: "payment_failed" }));
  assert.equal((await ledger()).length, 1);
});

test("a batch that is gone keeps its permission", async t => {
  const { guard, vault, ledger } = await setup(t);
  await guard.run(commit, async () => { vault.batches.delete(HASH); return { status: "committed" }; });
  assert.equal((await ledger()).length, 1);
});

test("an unsigned retry after a restart keeps the permission of the signed attempt", async t => {
  const first = await setup(t);
  await first.guard.run(commit, first.signing());
  const [before] = await first.ledger();
  first.guard.close();
  await new Promise(resolve => setTimeout(resolve, 100));
  const { guard, ledger, spentSeen } = await setup(t, { paths: first.paths });
  assert.deepEqual(await spentSeen(), { native: "100" });
  await assert.rejects(guard.run(commit, async () => { throw new Error("expired"); }), /expired/);
  assert.deepEqual(await ledger(), [before]);
});

test("a permission older than 24 hours no longer counts", async t => {
  const { state, spentSeen } = await setup(t);
  await mkdir(state, { recursive: true });
  const row = (operation, age) => ({ operation, spend: { native: "7" }, session: "s", decisionId: "d", at: Date.now() - age });
  await writeFile(`${state}/evm-holds.json`, JSON.stringify({ holds: [row(OP, 86_400_001), row(OTHER, 86_000_000)] }));
  assert.deepEqual(await spentSeen(), { native: "7" });
});

test("a journal that cannot be read leaves spent out of both snapshots", async t => {
  const { guard, state, engine, vault } = await setup(t);
  await mkdir(state, { recursive: true });
  await writeFile(`${state}/evm-holds.json`, "not json");
  await guard.run(prepare, async () => ({}));
  assert.deepEqual(engine.calls[0].snapshot.evm, {});
  engine.answer = { ...allowed(), decision: "deny", code: "snapshot_missing" };
  await assert.rejects(guard.run(commit, async () => assert.fail()), { code: "snapshot_missing" });
  assert.equal(engine.calls[1].snapshot.evm.spent, undefined);
  assert.equal(vault.batch.signed, false);
});

test("no signature if the permission cannot be saved", async t => {
  const { guard, state, engine, holds } = await setup(t);
  const decide = engine.decide;
  engine.decide = async call => {
    const decision = await decide(call);
    await mkdir(`${state}/evm-holds.json`, { recursive: true });
    return decision;
  };
  await assert.rejects(guard.run(commit, async () => assert.fail()), { code: "evm_hold_unavailable" });
  assert.deepEqual(await holds(), []);
  assert.equal(engine.records.length, 0);
  await rm(`${state}/evm-holds.json`, { recursive: true });
});

test("a permission is undone if the intent cannot be recorded", async t => {
  const { guard, engine, ledger, holds } = await setup(t);
  engine.recordOk = false;
  await assert.rejects(guard.run(commit, async () => assert.fail()), { code: "audit_unavailable" });
  assert.deepEqual([await ledger(), await holds()], [[], []]);
});

test("a denied commit reserves nothing", async t => {
  const { guard, engine, ledger } = await setup(t);
  engine.answer = { ...allowed({ native: "100" }), decision: "deny", code: "asset_daily_budget" };
  await assert.rejects(guard.run(commit, async () => assert.fail()), { code: "asset_daily_budget" });
  assert.deepEqual(await ledger(), []);
});

test("paper keeps its own journal", async t => {
  const { guard, engine, ledger, spentSeen } = await setup(t, { mode: "paper" });
  engine.answer = { ...allowed({ native: "100" }), mode: "paper" };
  assert.equal((await guard.run(commit, async () => assert.fail())).paper, true);
  assert.deepEqual(await ledger(), []);
  assert.equal((await ledger("paper-evm-holds.json")).length, 1);
  await guard.run(commit, async () => assert.fail());
  assert.deepEqual(engine.calls[1].snapshot.evm.spent, {});
  assert.equal((await ledger("paper-evm-holds.json")).length, 1);
  assert.equal((await guard.describe()).evm.spent.native, "100");
});

test("get_policy shows the EVM rules and what is left of each asset", async t => {
  const { guard, signing, config } = await setup(t);
  await guard.run(commit, signing());
  const { evm } = await guard.describe();
  assert.deepEqual(evm.recipients, [TO]);
  assert.deepEqual([evm.contracts, evm.allow_raw_calls], [[], false]);
  assert.deepEqual(evm.assets.native, { max_batch: "1000", max_daily: "3000" });
  assert.equal(evm.gas_caps.max_fee_per_gas, 50000000000);
  assert.deepEqual([evm.spent, evm.remaining_daily], [{ native: "100" }, { native: "2900" }]);
  assert.equal(evm.raw_calls, undefined);
  await writeFile(config, (await readFile(config, "utf8")).replace("allow_raw_calls: false", "allow_raw_calls: true").replace('max_daily: "3000"', 'max_daily: "50"'));
  const raw = (await guard.describe()).evm;
  assert.match(raw.raw_calls, /only the target and the native value/);
  assert.equal(raw.remaining_daily.native, "0");
});

test("get_policy shows the token registry of the operator, or that it cannot be read", async t => {
  const paths = await policyDir(t);
  const tokensFile = `${paths.dir}/tokens.yaml`;
  const token = { address: TOKEN, symbol: "T", decimals: 6 };
  await writeFile(tokensFile, `version: 1\nchain_id: 11155111\ntokens:\n  - {address: "${TOKEN}", symbol: T, decimals: 6}\n`);
  const { guard } = await setup(t, { paths, tokensFile });
  assert.deepEqual((await guard.describe()).evm.tokens, [token]);
  await writeFile(tokensFile, "{ not yaml");
  assert.equal((await guard.describe()).evm.tokens, "unreadable");
});
