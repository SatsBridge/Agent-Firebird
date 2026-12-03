import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { VaultClient, vaultFromEnv } from "../dist/vault/client.js";
import { VaultSession } from "../dist/vault/session.js";
import { PaymentFailedError } from "../dist/phoenixd/client.js";
import { backend, calls, rawSafe, safeAddress, ownerAddress, receipt, paymentHash, sessionK1, encodeLnurl } from "./fixtures/vault.mjs";

async function setup(t, overrides = {}) {
  const server = await backend();
  const dataDir = await mkdtemp(`${tmpdir()}/firebird-vault-`);
  const client = new VaultClient(server.phoenixd, { base: server.base, rpc: `${server.base}/rpc`, dataDir,
    maxFeeSat: 100, timeoutMs: 200, loginTimeoutMs: 300, ...overrides });
  t.after(async () => { client.close(); await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { ...server, client, dataDir };
}
test("status shares one login, pins identity, and excludes tokens and LNURLs", async t => {
  const { client, state, dataDir } = await setup(t);
  const [a, b] = await Promise.all([client.status(), client.status()]);
  assert.deepEqual(a, b);
  assert.equal(a.address, safeAddress);
  assert.equal(state.signs, 1);
  const pin = JSON.parse(await readFile(`${dataDir}/safe.json`, "utf8"));
  assert.equal(pin.safe, safeAddress);
  assert.ok(!JSON.stringify(a).includes("token"));
});
test("prepare verifies wire form, invoice and token; concurrent commits sign/pay once and cache receipt", async t => {
  const { client, state, dataDir } = await setup(t);
  const plan = await client.prepare(calls);
  const post = state.requests.find(req => req.url === "/prepare");
  assert.deepEqual(JSON.parse(new URLSearchParams(post.body).get("calls")), calls);
  assert.equal(post.authorization, "Bearer private-token");
  assert.equal(state.signs, 1);
  assert.equal(state.payments, 0);
  state.receiptRows = [receipt(plan.userOpHash)];
  const [a, b] = await Promise.all([client.commit(plan.accAbstOpK1, 0), client.commit(plan.accAbstOpK1, 0)]);
  assert.deepEqual(a, b);
  assert.equal(a.status, "committed");
  assert.equal(a.success, true);
  assert.equal(state.signs, 2);
  assert.equal(state.payments, 1);
  assert.deepEqual(await client.commit(plan.accAbstOpK1, 0), a);
  assert.ok(state.requests.some(req => req.url === "/receipts?rescan=no"));
  const log = await readFile(`${dataDir}/audit.jsonl`, "utf8");
  assert.ok(!/private-token|hidden|lntb1/.test(log));
  assert.match(log, /commit.payment_intent/);
  assert.match(log, /commit.paid/);
  assert.match(log, /commit.receipt/);
});
test("a reverted EVM receipt is final and never causes repayment", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.receiptRows = [receipt(plan.userOpHash, false)];
  const result = await client.commit(plan.accAbstOpK1, 0);
  assert.equal(result.status, "committed");
  assert.equal(result.success, false);
  await client.commit(plan.accAbstOpK1, 0);
  assert.equal(state.payments, 1);
});
test("pending receipt can later settle without signing or paying again", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "pending");
  state.receiptRows = [receipt(plan.userOpHash)];
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "committed");
  assert.equal(state.payments, 1);
  assert.equal(state.signs, 2);
});
test("unknown payment with no record is never automatically retried; later success reconciles", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.payError = new Error("timeout-private-response");
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "payment_unknown");
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "payment_unknown");
  assert.equal(state.payments, 1);
  state.paymentStatus = { status: "succeeded", sentSat: 11, routingFeeSat: 1 };
  state.receiptRows = [receipt(plan.userOpHash)];
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "committed");
  assert.equal(state.payments, 1);
});
test("already pending and paid invoices are reconciled before any signature or payment", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.paymentStatus = { status: "pending" };
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "payment_unknown");
  assert.equal(state.signs, 1);
  state.paymentStatus = { status: "succeeded", sentSat: 11, routingFeeSat: 1 };
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "pending");
  assert.equal(state.payments, 0);
});
test("definite payment failure may be explicitly retried after another signature", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.payError = new PaymentFailedError("refused", paymentHash);
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "payment_failed");
  state.payError = undefined;
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "pending");
  assert.equal(state.signs, 3);
  assert.equal(state.payments, 2);
});
test("signer or audit failure prevents payment; unknown-operation error explains restart recovery", async t => {
  const { client, state, dataDir } = await setup(t);
  const plan = await client.prepare(calls);
  state.signError = new Error("signer unavailable");
  await assert.rejects(client.commit(plan.accAbstOpK1, 0));
  assert.equal(state.payments, 0);
  state.signError = undefined;
  await rm(dataDir, { recursive: true });
  await writeFile(dataDir, "not-a-directory");
  await assert.rejects(client.commit(plan.accAbstOpK1, 0));
  assert.equal(state.payments, 0);
  await assert.rejects(client.commit("ff".repeat(32)), /restart/);
});
test("payment lookup failures prevent new payments", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.lookupError = true;
  await assert.rejects(client.commit(plan.accAbstOpK1, 0));
  assert.equal(state.payments, 0);
});
for (const invoicePatch of [
  { chain: "mainnet" }, { amount: null }, { amount: 0 }, { amount: 100001 }, { amount: 10001 },
  { description: "unrelated" }, { paymentHash: "../private" }, { expirySeconds: 0 },
]) test(`prepare rejects fee invoice ${JSON.stringify(invoicePatch)}`, async t => {
  const { client, state } = await setup(t);
  state.invoicePatch = invoicePatch;
  await assert.rejects(client.prepare(calls));
  assert.equal(state.payments, 0);
  assert.equal(state.signs, 1);
});
test("untrusted response, non-200, duplicate and modified operation are refused before operation signing", async t => {
  const { client, state } = await setup(t);
  state.responseStatus = 500;
  await assert.rejects(client.prepare(calls));
  state.responseStatus = 200;
  state.responseBody = {};
  await assert.rejects(client.prepare(calls));
  state.responseBody = undefined;
  state.operationPatch = { sender: ownerAddress };
  await assert.rejects(client.prepare(calls));
  state.operationPatch = undefined;
  await client.prepare(calls);
  await assert.rejects(client.prepare(calls), /already prepared/);
  assert.equal(state.signs, 1);
});
test("prepare refuses a call to the Safe itself before asking the backend for an operation", async t => {
  const { client, state } = await setup(t);
  await assert.rejects(client.prepare([...calls, { to: safeAddress.toLowerCase(), value: "0", data: "0xe318b52b" }]), /self_call/);
  assert.ok(!state.requests.some(req => req.url === "/prepare"));
  assert.equal(state.signs, 1);
  assert.equal(state.payments, 0);
});
for (const loginPatch of [
  { prepareUserOpUrl: "https://attacker.example/prepare" }, { receiptsUrl: "https://attacker.example/receipts" },
  { accAbstAddress: ownerAddress }, { accAbstParams: { ...rawSafe, threshold: "1" } },
]) test(`login refuses ${Object.keys(loginPatch)}`, async t => {
  const { client, state } = await setup(t);
  state.loginPatch = loginPatch;
  await assert.rejects(client.status());
});
test("explicit Safe and persisted identity mismatch fail closed", async t => {
  const { client } = await setup(t, { expectedSafe: ownerAddress });
  await assert.rejects(client.status(), /Configured Safe/);
  const second = await setup(t);
  await second.client.status();
  second.client.close();
  await writeFile(`${second.dataDir}/safe.json`, "{invalid");
  await assert.rejects(second.client.status());
});
test("new init invalidates previous login; owner key cannot change silently", async t => {
  const { client, state, send } = await setup(t);
  await client.status();
  send({ type: "init", sessionK1: "ef".repeat(32), chainId: 11155111,
    signSessionK1Lnurl: encodeLnurl(`https://attacker.example/?tag=login&k1=${"ef".repeat(32)}&action=register`) });
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(client.status());
  assert.equal(state.signs, 1);
});
test("wrong chain and a hung login time out without signing", async t => {
  const { client, state } = await setup(t, { loginTimeoutMs: 40 });
  state.initPatch = { chainId: 1 };
  await assert.rejects(client.status());
  assert.equal(state.signs, 0);
});
test("close cancels a login wait and an SSE reconnect is abortable", async t => {
  const { base } = await setup(t);
  const session = new VaultSession({ base, instance: "sepolia", timeoutMs: 1000, reconnectMs: 1, idleMs: 10,
    sign: async () => {}, audit: async () => {}, pin: async () => {} });
  const login = session.login();
  setTimeout(() => session.close(), 25);
  await assert.rejects(login);
});
test("receipts omit sensitive metadata and refuse malformed records and redirects", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.receiptRows = [receipt(plan.userOpHash), { receiptType: "transaction", password: "private-token" }];
  assert.equal((await client.receipts()).length, 1);
  state.receiptRows = [{ receiptType: "userOp", receipt: {} }];
  await assert.rejects(client.receipts(), /Unreadable/);
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "pending");
  state.receiptRedirect = true;
  await assert.rejects(client.receipts());
  assert.ok(!state.requests.some(req => req.url === "/stolen"));
});
test("balance uses finalized ETH and checks the RPC chain", async t => {
  const { client, state } = await setup(t);
  assert.equal((await client.balance()).balanceWei, "291");
  const balanceRequest = state.requests.find(req => req.url === "/rpc" && JSON.parse(req.body).method === "eth_getBalance");
  assert.equal(JSON.parse(balanceRequest.body).params[1], "finalized");
  state.chainId = "0x1";
  await assert.rejects(client.balance(), /chain mismatch/);
});
test("vault is opt-in and configuration rejects bad fee limits and credentials in URLs", () => {
  const old = process.env.SATSBRIDGE_URL;
  delete process.env.SATSBRIDGE_URL;
  try { assert.equal(vaultFromEnv({}), undefined); } finally { if (old !== undefined) process.env.SATSBRIDGE_URL = old; }
  assert.throws(() => new VaultClient({}, { base: "https://user:pass@example.com", rpc: "https://rpc.example", maxFeeSat: 1, dataDir: "/tmp" }));
  assert.throws(() => new VaultClient({}, { base: "https://example.com", rpc: "https://rpc.example", maxFeeSat: NaN, dataDir: "/tmp" }));
});

test("BOLT11 absolute expiry rejects an old invoice even if its lifetime is positive", async t => {
  const { feeInvoice } = await import("./fixtures/vault.mjs");
  const { invoiceDeadline } = await import("../dist/vault/client.js");
  assert.ok(invoiceDeadline(feeInvoice()) > Date.now());
  assert.throws(() => invoiceDeadline(feeInvoice(Math.floor(Date.now() / 1000) - 600)));
  assert.throws(() => invoiceDeadline(feeInvoice(Math.floor(Date.now() / 1000) + 3600)));
  assert.throws(() => invoiceDeadline("lntb1invalid"));
  const { client, state } = await setup(t);
  state.preparePatch = { feeInvoiceLn: feeInvoice(Math.floor(Date.now() / 1000) - 600) };
  await assert.rejects(client.prepare(calls), /expired/);
  assert.equal(state.payments, 0);
});
test("SSE rejects an unauthorized connection, reconnects without its expired bearer, and can be closed", async t => {
  const { client, state } = await setup(t, { loginTimeoutMs: 2500 });
  client.session.token = "expired-token";
  state.streamStatus = 401;
  const login = client.status();
  setTimeout(() => { state.streamStatus = 200; }, 25);
  await login;
  const streams = state.requests.filter(request => request.url.startsWith("/api/v1/vault"));
  assert.equal(streams[0].authorization, "Bearer expired-token");
  assert.equal(streams[1].authorization, undefined);
});

test("an expired bearer on a vault HTTP request invalidates login for the next explicit call", async t => {
  const { client, state } = await setup(t);
  state.responseStatus = 401;
  await assert.rejects(client.prepare(calls));
  assert.equal(client.session.current, undefined);
  assert.equal(client.session.token, undefined);
  state.responseStatus = 200;
  const result = await client.prepare(calls);
  assert.ok(result.accAbstOpK1);
  assert.equal(state.signs, 2);
  assert.equal(state.payments, 0);
});

test("the vault stream uses the configured instance; sepolia is the default and others are refused", async t => {
  const first = await setup(t);
  await first.client.status();
  assert.deepEqual([...new Set(first.state.instances)], ["sepolia"]);
  const second = await setup(t, { instance: "testnet" });
  await second.client.status();
  assert.deepEqual([...new Set(second.state.instances)], ["testnet"]);
  assert.throws(() => new VaultClient({}, { base: "https://example.com", rpc: "https://rpc.example", maxFeeSat: 1, dataDir: "/tmp", instance: "mainnet" }), /Unsupported vault instance/);
  const old = { url: process.env.SATSBRIDGE_URL, instance: process.env.SATSBRIDGE_INSTANCE };
  try {
    process.env.SATSBRIDGE_URL = "https://example.com";
    process.env.SATSBRIDGE_INSTANCE = "arbitrum";
    assert.throws(() => vaultFromEnv({}), /Unsupported vault instance/);
    process.env.SATSBRIDGE_INSTANCE = "testnet";
    assert.ok(vaultFromEnv({}));
  } finally {
    for (const [key, value] of [["SATSBRIDGE_URL", old.url], ["SATSBRIDGE_INSTANCE", old.instance]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
test("the identity pin binds the instance; a pin without one is a testnet pin", async t => {
  const first = await setup(t);
  await first.client.status();
  const pin = JSON.parse(await readFile(`${first.dataDir}/safe.json`, "utf8"));
  assert.equal(pin.instance, "sepolia");
  const moved = new VaultClient(first.phoenixd, { base: first.base, rpc: `${first.base}/rpc`, dataDir: first.dataDir,
    maxFeeSat: 100, timeoutMs: 200, loginTimeoutMs: 300, instance: "testnet" });
  t.after(() => moved.close());
  await assert.rejects(moved.status(), /pin mismatch/);
  const { instance: _instance, ...legacy } = pin;
  await writeFile(`${first.dataDir}/safe.json`, JSON.stringify(legacy));
  moved.close();
  assert.equal((await moved.status()).address, safeAddress);
  first.client.close();
  await assert.rejects(first.client.status(), /pin mismatch/);
});
test("a matching configured Safe needs no stored pin", async t => {
  const { client, dataDir } = await setup(t, { expectedSafe: safeAddress.toLowerCase() });
  assert.equal((await client.status()).address, safeAddress);
  await assert.rejects(readFile(`${dataDir}/safe.json`), { code: "ENOENT" });
});
test("commit keeps polling after a failed receipt lookup and does not pay again", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.receiptRows = [{ receiptType: "userOp", receipt: {} }];
  setTimeout(() => { state.receiptRows = [receipt(plan.userOpHash)]; }, 300);
  const result = await client.commit(plan.accAbstOpK1, 5000);
  assert.equal(result.status, "committed");
  assert.equal(state.payments, 1);
});
