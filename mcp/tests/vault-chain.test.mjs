import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { keccak256, pad } from "viem";
import { VaultClient } from "../dist/vault/client.js";
import { effectOf } from "../dist/vault/chain.js";
import { PROXY_RUNTIME_HASH } from "../dist/vault/constants.js";
import { PINNED, validateSafe } from "../dist/vault/security.js";
import { PaymentFailedError } from "../dist/phoenixd/client.js";
import { backend, calls, factory, ownerAddress, ownerKey, paymentHash, rawSafe, receipt, safeAddress } from "./fixtures/vault.mjs";
import { EVENT_TOPIC, eventLog, RUNTIME, SENTINEL, transferLog, deployedLog, beforeExecutionLog } from "./fixtures/chain.mjs";

const recorded = JSON.parse(await readFile(new URL("./fixtures/receipt-swap-sepolia.json", import.meta.url)));
const OTHER = "0x1111111111111111111111111111111111111111";
const safe = validateSafe(rawSafe, ownerKey, ownerAddress, safeAddress);

async function setup(t, overrides = {}) {
  const server = await backend();
  const dataDir = await mkdtemp(`${tmpdir()}/firebird-chain-`);
  const client = new VaultClient(server.phoenixd, { base: server.base, rpc: `${server.base}/rpc`, dataDir,
    maxFeeSat: 100, timeoutMs: 5000, loginTimeoutMs: 5000, ...overrides });
  t.after(async () => { client.close(); await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const rpc = () => server.state.requests.filter(request => request.url === "/rpc").map(request => JSON.parse(request.body));
  const prepares = () => server.state.requests.filter(request => request.url === "/prepare").length;
  const audit = async type => (await readFile(`${dataDir}/audit.jsonl`, "utf8"))
    .trim().split("\n").map(line => JSON.parse(line)).filter(event => event.type === type);
  return { ...server, client, dataDir, rpc, prepares, audit };
}
const unsigned = state => assert.deepEqual([state.signs, state.payments], [1, 0]);

test("the proxy runtime hash is the one of the pinned proxy code", () => {
  assert.equal((RUNTIME.length - 2) / 2, 171);
  assert.equal(keccak256(RUNTIME), PROXY_RUNTIME_HASH);
});

test("a matching Safe passes; one check reads one block and commit.intent records it", async t => {
  const { client, state, rpc, audit } = await setup(t);
  const plan = await client.prepare(calls);
  const reads = rpc().filter(call => ["eth_getCode", "eth_getStorageAt", "eth_call"].includes(call.method));
  assert.equal(reads.length, 7);
  assert.deepEqual([...new Set(reads.map(call => call.params.at(-1)))], ["0xc8"]);
  await client.commit(plan.accAbstOpK1, 0);
  const [intent] = await audit("commit.intent");
  assert.deepEqual([intent.block, intent.safeState, intent.deployed], ["200", "ok", true]);
});

const mismatches = [
  ["code", { code: "0x6080" }],
  ["singleton", { singleton: OTHER }],
  ["owners", { owners: [...safe.owners.map(owner => owner.address), OTHER] }],
  ["owners", { owners: [safe.owners[0].address, OTHER] }],
  ["threshold", { threshold: 1n }],
  ["modules", { modules: [PINNED.safe4337ModuleAddress, OTHER] }],
  ["modules", { next: OTHER }],
  ["guard", { guard: pad(OTHER) }],
  ["fallbackHandler", { handler: OTHER }],
];
for (const [field, patch] of mismatches) test(`prepare and commit refuse a changed Safe: ${field} ${Object.keys(patch)}`, async t => {
  const { client, state, prepares, audit } = await setup(t);
  const plan = await client.prepare(calls);
  Object.assign(state.chain, patch);
  const refusal = new RegExp(`safe_state_mismatch: ${field}`);
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), refusal);
  await assert.rejects(client.prepare([{ ...calls[0], value: "1" }]), refusal);
  assert.equal(prepares(), 1);
  unsigned(state);
  assert.deepEqual(await audit("commit.intent"), []);
  assert.equal((await client.status()).safeState, `mismatch: ${field}`);
});

test("the order of the owners does not matter", async t => {
  const { client, state } = await setup(t);
  state.chain.owners = [...state.chain.owners].reverse();
  await client.prepare(calls);
});

const failures = [
  ["a stale head", state => { state.chain.age = 301; }, /evm_state_stale/],
  ["an RPC that is not Helios", state => { state.chain.version = "Geth/v1"; }, /evm_rpc_unverified/],
  ["another chain", state => { state.chainId = "0x1"; }, /evm_rpc_unverified/],
  ["an unreachable RPC", state => { state.chain.down = true; }, /evm_state_unavailable/],
  ["a hung read", state => { state.chain.hang.add("eth_getCode"); }, /evm_state_unavailable/],
];
for (const [name, break_, refusal] of failures) test(`${name} stops prepare and commit without a signature or payment`, async t => {
  const first = await setup(t, { chainTimeoutMs: 300 });
  break_(first.state);
  await assert.rejects(first.client.prepare(calls), refusal);
  assert.equal(first.prepares(), 0);
  unsigned(first.state);
  const status = await first.client.status();
  assert.deepEqual([status.safeState, status.deployed], ["unavailable", null]);
  const second = await setup(t, { chainTimeoutMs: 300 });
  const plan = await second.client.prepare(calls);
  break_(second.state);
  await assert.rejects(second.client.commit(plan.accAbstOpK1, 0), error => refusal.test(error.message) && !/private/.test(error.message));
  unsigned(second.state);
});

test("every new signature checks the chain again, and a paid batch does not", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.payError = new PaymentFailedError("refused", paymentHash);
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "payment_failed");
  state.chain.threshold = 1n;
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), /safe_state_mismatch: threshold.*can still execute/);
  assert.deepEqual([state.signs, state.payments], [2, 1]);
  state.paymentStatus = { status: "succeeded", sentSat: 11, routingFeeSat: 1 };
  state.chain.down = true;
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "pending");
});

test("factory data must agree with the code on chain", async t => {
  const first = await setup(t);
  first.state.chain.code = "0x";
  await assert.rejects(first.client.prepare(calls), /deployment_mismatch.*retry in about one minute/);
  first.state.operationPatch = factory;
  const deploy = await first.client.prepare(calls);
  first.state.chain.code = RUNTIME;
  await assert.rejects(first.client.commit(deploy.accAbstOpK1, 0), /deployment_mismatch.*prepare a new batch/);
  await assert.rejects(first.client.prepare([{ ...calls[0], value: "1" }]), /deployment_mismatch.*retry in about one minute/);
  unsigned(first.state);
});

test("the chain alone sets deployed, and the next batch needs no restart", async t => {
  const { client, state } = await setup(t);
  state.loginPatch = { accAbstDeployed: true };
  state.chain.code = "0x";
  assert.deepEqual(await client.status(), { address: safeAddress, chainId: 11155111, deployed: false, safeState: "ok" });
  assert.equal(client.session.current.deployed, false);
  state.operationPatch = factory;
  const deploy = await client.prepare(calls);
  state.receiptRows = [receipt(deploy.userOpHash, false)];
  assert.equal((await client.commit(deploy.accAbstOpK1, 0)).status, "committed");
  assert.equal(client.session.current.deployed, false);
  state.chain.code = RUNTIME;
  state.operationPatch = undefined;
  state.paymentStatus = { status: "none" };
  await client.prepare([{ ...calls[0], value: "1" }]);
  assert.equal(client.session.current.deployed, true);
});

test("a deployment is prepared only for a Safe without code and is used again while it is open", async t => {
  const { client, state, prepares, audit } = await setup(t);
  await assert.rejects(client.prepareDeploy(), /already deployed; nothing was signed or paid/);
  unsigned(state);
  const other = await client.prepare([{ ...calls[0], value: "1" }]);
  await assert.rejects(client.deploy(other.accAbstOpK1, 0), /Not a deployment/);
  state.chain.code = "0x";
  state.operationPatch = factory;
  const [key, same] = await Promise.all([client.prepareDeploy(), client.prepareDeploy()]);
  assert.equal(same, key);
  assert.equal(await client.prepareDeploy(), key);
  assert.equal(prepares(), 3);
  assert.deepEqual(JSON.parse(new URLSearchParams(state.requests.filter(r => r.url === "/prepare").at(-1).body).get("calls")), calls);
  // No receipt yet: the fee is paid and the result is pending.
  assert.equal((await client.deploy(key, 0)).status, "pending");
  assert.equal(await client.prepareDeploy(), key);
  state.chain.code = RUNTIME;
  state.receiptRows = [receipt(state.lastPrepared.userOpHash)];
  const done = await client.deploy(key, 0);
  assert.deepEqual([done.status, done.address, done.deployed], ["committed", safeAddress, true]);
  assert.equal(state.payments, 1);
  assert.equal((await audit("commit.paid")).length, 1);
  await assert.rejects(client.deploy(key, 0), /already completed/);
  state.operationPatch = undefined;
  await assert.rejects(client.prepareDeploy(), /already deployed/);
});

test("an unsigned deployment that expired is prepared again", async t => {
  const { client, state, prepares } = await setup(t);
  state.chain.code = "0x";
  state.operationPatch = factory;
  const realNow = Date.now;
  const first = await client.prepareDeploy();
  t.after(() => { Date.now = realNow; });
  Date.now = () => realNow() + 296_000;
  state.operationPatch = { ...factory, nonce: "2" };
  assert.notEqual(await client.prepareDeploy(), first);
  assert.equal(prepares(), 2);
});

const HASH = `0x${"aa".repeat(32)}`;
const TX = `0x${"ef".repeat(32)}`;
const logged = (patch = {}) => eventLog({ userOpHash: HASH, sender: safeAddress, ...patch });
async function reported(t, found, overrides) {
  const context = await setup(t, overrides);
  context.state.receiptRows = [receipt(HASH)];
  if (found) context.state.chain.receipts.set(TX, found);
  return context;
}

test("a receipt that the chain confirms is verified and says whether it is final", async t => {
  const { client, state } = await reported(t, logged());
  const [row] = (await client.receipts()).receipts;
  assert.deepEqual([row.verified, row.finalized, row.mismatch, row.error], [true, true, undefined, undefined]);
  state.chain.finalized = 100;
  assert.equal((await client.receipts()).receipts[0].finalized, false);
});

for (const [name, found, field] of [
  ["another block", logged({ block: 124 }), "block"],
  ["no log", { block: 123, logs: [] }, "log"],
  ["a log of another contract", logged({ address: OTHER }), "log"],
  ["a log of another operation", logged({ userOpHash: `0x${"bb".repeat(32)}` }), "log"],
  ["a log of another sender", logged({ sender: OTHER }), "log"],
  ["a failed operation", logged({ success: false }), "success"],
  ["another gas cost", logged({ cost: 1n }), "actualGasCost"],
  ["other gas used", logged({ used: 1n }), "actualGasUsed"],
]) test(`a receipt with ${name} is shown and reported as a mismatch`, async t => {
  const { client, audit } = await reported(t, found);
  const [row] = (await client.receipts()).receipts;
  assert.equal(row.verified, false);
  assert.equal(row.mismatch, field);
  assert.match(row.error, new RegExp(`receipt_mismatch: ${field}`));
  assert.equal(row.success, true);
  const [event] = await audit("receipt_mismatch");
  assert.deepEqual([event.userOpHash, event.transactionHash, event.mismatch], [HASH, TX, field]);
});

test("a receipt that Helios cannot show yet is pending; an old one is out of window", async t => {
  const { client, state } = await reported(t);
  assert.equal((await client.receipts()).receipts[0].verified, "pending");
  state.chain.head = 123 + 8191;
  assert.equal((await client.receipts()).receipts[0].verified, "out_of_window");
});

test("without Helios the receipts are listed as unverified with the reason", async t => {
  const { client, state, audit } = await reported(t, logged());
  await client.status();
  state.chain.down = true;
  const [row] = (await client.receipts()).receipts;
  assert.equal(row.verified, false);
  assert.match(row.reason, /evm_state_unavailable/);
  assert.equal(row.mismatch, undefined);
  state.chain.down = false;
  state.chain.fail.add("eth_getTransactionReceipt");
  assert.match((await client.receipts()).receipts[0].reason, /evm_state_unavailable/);
  const slow = await reported(t, logged(), { receiptsTimeoutMs: 300 });
  slow.state.chain.hang.add("eth_getTransactionReceipt");
  assert.equal((await slow.client.receipts()).receipts[0].verified, "pending");
});

test("at most 20 receipts are verified, newest first", async t => {
  const { client, state, rpc } = await setup(t);
  state.receiptRows = Array.from({ length: 22 }, (_, index) => {
    const row = receipt(HASH);
    row.receipt.receipt = { transactionHash: `0x${index.toString(16).padStart(64, "0")}`, blockNumber: `${100 + index}n` };
    return row;
  });
  const { receipts: rows, omitted } = await client.receipts();
  assert.deepEqual([rows.length, omitted, rows[0].blockNumber, rows.at(-1).blockNumber], [20, 2, "121", "102"]);
  assert.equal(rpc().filter(call => call.method === "eth_getTransactionReceipt").length, 20);
  const two = await client.receipts({ limit: 2 });
  assert.deepEqual([two.receipts.map(row => row.blockNumber), two.omitted], [["121", "120"], 20]);
});

for (const [name, success, verified] of [["agrees", true, true], ["disagrees", false, false]]) {
  test(`commit stays committed when the chain ${name} with the receipt`, async t => {
    const { client, state, audit } = await setup(t);
    const plan = await client.prepare(calls);
    state.receiptRows = [receipt(plan.userOpHash)];
    state.chain.receipts.set(TX, eventLog({ userOpHash: plan.userOpHash, sender: safeAddress, success }));
    const result = await client.commit(plan.accAbstOpK1, 0);
    assert.deepEqual([result.status, result.success, result.verified], ["committed", true, verified]);
    assert.equal((await audit("receipt_mismatch")).length, success ? 0 : 1);
    assert.equal((await audit("commit.receipt"))[0].receipt.verified, verified);
  });
}

const TOKEN = "0x2222222222222222222222222222222222222222";
const TOKEN_B = "0x3333333333333333333333333333333333333333";

function operation(logs, { before = [], success = true } = {}) {
  const found = eventLog({ userOpHash: HASH, sender: safeAddress, success });
  return { block: found.block, logs: [...before, beforeExecutionLog(), ...logs, ...found.logs] };
}
async function effect(t, found, success = true) {
  const context = await reported(t, found);
  context.state.receiptRows = [receipt(HASH, success)];
  return (await context.client.receipts()).receipts[0].effect;
}

test("a verified receipt says which tokens left and reached the Safe", async t => {
  assert.deepEqual(await effect(t, operation([
    transferLog(TOKEN, safeAddress, OTHER, 5n),
    transferLog(TOKEN, OTHER, TOKEN_B, 4n),
    transferLog(TOKEN, safeAddress, OTHER, 0n),
  ])), { kind: "transfer", deployed: false,
    transfers: [{ token: TOKEN, direction: "out", amount: "5", counterparty: OTHER }] });
});

test("two movements are listed as transfers: a log does not tell a swap", async t => {
  const found = await effect(t, operation([transferLog(TOKEN, safeAddress, OTHER, 5n), transferLog(TOKEN_B, OTHER, safeAddress, 9n)]));
  assert.equal(found.kind, "transfer");
  assert.deepEqual(found.transfers.map(leg => [leg.direction, leg.amount]), [["out", "5"], ["in", "9"]]);
});

test("a transfer of the Safe to itself is not an expense", async t => {
  assert.deepEqual((await effect(t, operation([transferLog(TOKEN, safeAddress, safeAddress, 5n)]))).transfers.map(leg => leg.direction), ["self"]);
});

test("without the start of the execution there is no effect, and the receipt stays verified", async t => {
  const found = logged();
  found.logs.unshift(transferLog(TOKEN, safeAddress, OTHER, 5n));
  const { client } = await reported(t, found);
  const [row] = await client.receipts().then(result => result.receipts);
  assert.deepEqual([row.verified, row.effect], [true, undefined]);
});

test("an unreadable transfer log removes the effect, not the verification", async t => {
  const bad = transferLog(TOKEN, safeAddress, OTHER, 5n);
  bad.data = `0x${"zz".repeat(32)}`;
  const { client } = await reported(t, operation([bad]));
  const [row] = (await client.receipts()).receipts;
  assert.deepEqual([row.verified, row.effect], [true, undefined]);
});

test("a recorded Sepolia swap: validation logs and the bundler payment are left out", () => {
  const { logs } = recorded;
  const own = logs.findLast(log => log.address.toLowerCase() === PINNED.entryPoint.toLowerCase() && log.topics[0] === EVENT_TOPIC);
  const found = effectOf(logs, own, `0x${own.topics[2].slice(26)}`, own.topics[1], true);
  assert.deepEqual(found.transfers.map(leg => [leg.token.slice(0, 6), leg.direction, leg.amount]),
    [["native", "out", "100000000000000"], ["0x1c7d", "in", "4706251"]]);
  assert.equal(found.kind, "transfer");
});

test("transfers of another operation in the same transaction are not ours", async t => {
  const other = eventLog({ userOpHash: `0x${"bb".repeat(32)}`, sender: OTHER });
  const found = operation([], { before: [] });
  found.logs.splice(1, 0, transferLog(TOKEN, safeAddress, OTHER, 7n), ...other.logs);
  found.logs.push(transferLog(TOKEN, OTHER, safeAddress, 8n));
  assert.deepEqual(await effect(t, found), { kind: "call", deployed: false, transfers: [] });
});

test("a deployment is read from the validation phase; a token with an indexed id is not an amount", async t => {
  const nft = transferLog(TOKEN, safeAddress, OTHER, 1n);
  nft.topics.push(pad("0x01"));
  nft.data = "0x";
  assert.deepEqual(await effect(t, operation([nft], { before: [deployedLog(HASH, safeAddress)] })), { kind: "deploy", deployed: true, transfers: [] });
});

test("a failed operation lists no transfers", async t => {
  assert.deepEqual(await effect(t, operation([transferLog(TOKEN, safeAddress, OTHER, 5n)], { success: false }), false),
    { kind: "failed", deployed: false, transfers: [] });
});

test("an unverified receipt has no effect", async t => {
  assert.equal(await effect(t, logged({ cost: 1n })), undefined);
});

test("a transfer logged by the system address is native ETH", async t => {
  const system = "0xfffffffffffffffffffffffffffffffffffffffe";
  const found = await effect(t, operation([transferLog(system, safeAddress, OTHER, 5n), transferLog(TOKEN, OTHER, safeAddress, 9n)]));
  assert.deepEqual(found.transfers.map(leg => leg.token), ["native", TOKEN]);
});

test("a userOpHash finds an old receipt, in any case, and only it is verified", async t => {
  const { client, state, rpc } = await setup(t);
  const old = `0x${"cc".repeat(32)}`;
  state.receiptRows = Array.from({ length: 22 }, (_, index) => {
    const row = receipt(index ? HASH : old);
    row.receipt.receipt = { transactionHash: `0x${index.toString(16).padStart(64, "0")}`, blockNumber: `${100 + index}n` };
    return row;
  });
  const found = await client.receipts({ userOpHash: `0x${"CC".repeat(32)}` });
  assert.deepEqual([found.receipts.map(row => row.blockNumber), found.omitted], [["100"], 0]);
  assert.equal(rpc().filter(call => call.method === "eth_getTransactionReceipt").length, 1);
  assert.deepEqual(await client.receipts({ userOpHash: `0x${"dd".repeat(32)}` }), { receipts: [], omitted: 0 });
});

async function paidWith(t, found, waitMs, later) {
  const context = await setup(t);
  const plan = await context.client.prepare(calls);
  context.state.receiptRows = [receipt(plan.userOpHash)];
  if (found) context.state.chain.receipts.set(TX, found(plan.userOpHash));
  if (later) setTimeout(() => later(context.state.chain, plan.userOpHash), 300);
  const started = Date.now();
  const result = await context.client.commit(plan.accAbstOpK1, waitMs);
  return { ...context, plan, result, took: Date.now() - started };
}
const confirmed = userOpHash => eventLog({ userOpHash, sender: safeAddress });

test("commit waits for Helios within waitMs, then answers verified once", async t => {
  const { result, state, audit, rpc } = await paidWith(t, undefined, 8000, (chain, hash) => chain.receipts.set(TX, confirmed(hash)));
  assert.deepEqual([result.status, result.verified], ["committed", true]);
  assert.ok(rpc().filter(call => call.method === "eth_getTransactionReceipt").length > 1);
  assert.deepEqual([state.signs, state.payments], [2, 1]);
  assert.equal((await audit("commit.receipt")).length, 1);
});

test("commit answers pending when waitMs ends first, and the operation is completed", async t => {
  const { result, client, plan, took } = await paidWith(t, undefined, 1500);
  assert.deepEqual([result.status, result.verified], ["committed", "pending"]);
  assert.ok(took >= 1000 && took < 4000, String(took));
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), /already completed/);
});

test("a hanging Helios does not stretch commit far past waitMs, and pending stays pending", async t => {
  const { result, took } = await paidWith(t, undefined, 1500, chain => chain.hang.add("eth_getBlockByNumber"));
  assert.equal(result.verified, "pending");
  assert.ok(took < 4000, String(took));
});

test("a mismatch ends the wait at once", async t => {
  const { result, took, audit } = await paidWith(t, userOpHash => eventLog({ userOpHash, sender: safeAddress, cost: 1n }), 8000);
  assert.deepEqual([result.verified, result.mismatch], [false, "actualGasCost"]);
  assert.ok(took < 4000, String(took));
  assert.equal((await audit("receipt_mismatch")).length, 1);
});
