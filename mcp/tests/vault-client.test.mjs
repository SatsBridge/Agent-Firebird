import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { VaultClient, vaultFromEnv } from "../dist/vault/client.js";
import { VaultSession } from "../dist/vault/session.js";
import { PaymentFailedError } from "../dist/phoenixd/client.js";
import { validateSafe, safeAddress as deriveSafe } from "../dist/vault/security.js";
import { backend, calls, ownerKey, rawSafe, safeAddress, ownerAddress, receipt, paymentHash, sessionK1, encodeLnurl } from "./fixtures/vault.mjs";

const COMPLETED = /already completed.*get_receipts.*userOpHash.*prepare.*audit\.jsonl/;
const CAPACITY = /capacity reached/;
const nth = index => [{ ...calls[0], value: String(index) }];
async function unresolved(client, count) {
  const plans = [];
  for (let index = 0; index < count; index++) plans.push(await client.prepare(nth(index)));
  return plans;
}
async function complete({ client, state }, wanted, success = true) {
  const plan = await client.prepare(wanted);
  state.paymentStatus = { status: "none" };
  state.receiptRows = [receipt(plan.userOpHash, success)];
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "committed");
  return plan;
}
async function setup(t, overrides = {}) {
  const server = await backend();
  const dataDir = await mkdtemp(`${tmpdir()}/firebird-vault-`);
  const client = new VaultClient(server.phoenixd, { base: server.base, rpc: `${server.base}/rpc`, dataDir,
    maxFeeSat: 100, timeoutMs: 5000, loginTimeoutMs: 5000, ...overrides });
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
test("prepare verifies wire form, invoice and token; concurrent commits sign/pay once and share the receipt", async t => {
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
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), COMPLETED);
  assert.equal(state.signs, 2);
  assert.equal(state.payments, 1);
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
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), COMPLETED);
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
    maxFeeSat: 100, timeoutMs: 5000, loginTimeoutMs: 5000, instance: "testnet" });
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

const parsedSafe = validateSafe(rawSafe, ownerKey, ownerAddress, safeAddress);
const otherOwner = "0x1111111111111111111111111111111111111111";
for (const [name, patch] of [
  ["salt", { saltNonce: 1n }],
  ["service owner", { owners: [{ address: otherOwner }, parsedSafe.owners[1]] }],
]) test(`a changed ${name} is refused after a restart`, async t => {
  const first = await setup(t);
  await first.client.status();
  first.client.close();
  const changed = { ...parsedSafe, ...patch };
  first.state.loginPatch = { accAbstAddress: deriveSafe(changed), accAbstParams: {
    ...rawSafe, saltNonce: changed.saltNonce.toString(), owners: changed.owners } };
  const restarted = new VaultClient(first.phoenixd, { base: first.base, rpc: `${first.base}/rpc`, dataDir: first.dataDir,
    maxFeeSat: 100, timeoutMs: 5000, loginTimeoutMs: 5000 });
  t.after(() => restarted.close());
  await assert.rejects(restarted.status(), /pin mismatch/);
});
test("a pushed init is not signed by itself and login signatures are limited", async t => {
  const { client, state, send, base } = await setup(t);
  await client.status();
  const k1 = "ef".repeat(32);
  send({ type: "init", sessionK1: k1, chainId: 11155111,
    signSessionK1Lnurl: encodeLnurl(`${base}/login?tag=login&k1=${k1}&action=register`) });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(state.signs, 1);
  for (let attempt = 2; attempt <= 10; attempt++) {
    client.close();
    await client.status();
  }
  client.close();
  await assert.rejects(client.status(), /rate limit/);
  assert.equal(state.signs, 10);
});

const auditEvents = async (dataDir, type) => (await readFile(`${dataDir}/audit.jsonl`, "utf8"))
  .trim().split("\n").map(line => JSON.parse(line)).filter(event => event.type === type);
const restart = (t, first) => {
  first.client.close();
  const client = new VaultClient(first.phoenixd, { base: first.base, rpc: `${first.base}/rpc`, dataDir: first.dataDir,
    maxFeeSat: 100, timeoutMs: 5000, loginTimeoutMs: 5000 });
  t.after(() => client.close());
  return client;
};
const watchPinAudit = (client, before) => {
  const audit = client.audit.bind(client);
  client.audit = async event => {
    if (event.type === "pin.intent") await before();
    await audit(event);
  };
};
test("the identity pin is audited once, before it exists", async t => {
  const first = await setup(t);
  const seen = [];
  watchPinAudit(first.client, async () => seen.push(await readFile(`${first.dataDir}/safe.json`, "utf8").catch(error => error.code)));
  await first.client.status();
  await restart(t, first).status();
  assert.deepEqual(seen, ["ENOENT"]);
  const events = await auditEvents(first.dataDir, "pin.intent");
  assert.equal(events.length, 1);
  const { at, type: _type, ...pinned } = events[0];
  assert.ok(at);
  assert.deepEqual(pinned, JSON.parse(await readFile(`${first.dataDir}/safe.json`, "utf8")));
});
test("a pin that another writer creates meanwhile wins", async t => {
  const { client, dataDir } = await setup(t);
  const other = JSON.stringify({ origin: "https://other.example", instance: "sepolia", chainId: 11155111, safe: ownerAddress, ownerKey });
  watchPinAudit(client, () => writeFile(`${dataDir}/safe.json`, other));
  await assert.rejects(client.status(), /pin mismatch/);
  assert.equal(await readFile(`${dataDir}/safe.json`, "utf8"), other);
});
test("an unaudited identity pin is not kept", async t => {
  const { client, phoenixd, dataDir } = await setup(t);
  const sign = phoenixd.lnurlAuth;
  phoenixd.lnurlAuth = async lnurl => {
    await rm(`${dataDir}/audit.jsonl`);
    await mkdir(`${dataDir}/audit.jsonl`);
    await sign(lnurl);
  };
  await assert.rejects(client.status());
  await assert.rejects(readFile(`${dataDir}/safe.json`), { code: "ENOENT" });
});

const MAY_EXECUTE = /signed operation can still execute.*twice/;
const later = t => {
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 600_000);
};
test("results after signing say that the operation can still execute", async t => {
  const failed = await setup(t);
  const first = await failed.client.prepare(calls);
  failed.state.payError = new PaymentFailedError("refused", paymentHash);
  const result = await failed.client.commit(first.accAbstOpK1, 0);
  assert.equal(result.status, "payment_failed");
  assert.match(result.next, MAY_EXECUTE);

  const unknown = await setup(t);
  const second = await unknown.client.prepare(calls);
  unknown.state.payError = new Error("timeout");
  for (let attempt = 0; attempt < 2; attempt++) {
    const outcome = await unknown.client.commit(second.accAbstOpK1, 0);
    assert.equal(outcome.status, "payment_unknown");
    assert.match(outcome.next, MAY_EXECUTE);
  }

  const paid = await setup(t);
  const third = await paid.client.prepare(calls);
  const pending = await paid.client.commit(third.accAbstOpK1, 0);
  assert.equal(pending.status, "pending");
  assert.match(pending.next, MAY_EXECUTE);
});
test("an expired signed batch is kept and its error says that it can still execute", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.payError = new PaymentFailedError("refused", paymentHash);
  await client.commit(plan.accAbstOpK1, 0);
  later(t);
  state.paymentStatus = { status: "none" };
  await client.prepare([{ ...calls[0], value: "1" }]);
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), MAY_EXECUTE);
});
test("a failed signature request counts as possibly signed", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.signError = new Error("signer-private-timeout");
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), error => /A signature was requested/.test(error.message)
    && MAY_EXECUTE.test(error.message) && !error.message.includes("signer-private"));
  later(t);
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), MAY_EXECUTE);
});

test("a batch that was never signed or paid is not described as signed", async t => {
  const expired = await setup(t);
  const first = await expired.client.prepare(calls);
  const external = await setup(t);
  const second = await external.client.prepare(calls);
  external.state.paymentStatus = { status: "pending" };
  const unknown = await external.client.commit(second.accAbstOpK1, 0);
  external.state.paymentStatus = { status: "succeeded", sentSat: 11, routingFeeSat: 1 };
  const pending = await external.client.commit(second.accAbstOpK1, 0);
  for (const result of [unknown, pending]) assert.doesNotMatch(result.next, /signed operation/);
  later(t);
  await assert.rejects(expired.client.commit(first.accAbstOpK1, 0), error => /expired/.test(error.message) && !/signed operation/.test(error.message));
});
test("errors after a successful signature say that the operation can still execute", async t => {
  const unaudited = await setup(t);
  const first = await unaudited.client.prepare(calls);
  const sign = unaudited.phoenixd.lnurlAuth;
  unaudited.phoenixd.lnurlAuth = async lnurl => {
    await sign(lnurl);
    await rm(`${unaudited.dataDir}/audit.jsonl`);
    await mkdir(`${unaudited.dataDir}/audit.jsonl`);
  };
  const signedOnly = error => MAY_EXECUTE.test(error.message) && !/requested|EISDIR|audit\.jsonl/.test(error.message);
  await assert.rejects(unaudited.client.commit(first.accAbstOpK1, 0), signedOnly);
  assert.equal(unaudited.state.payments, 0);

  const blind = await setup(t);
  const second = await blind.client.prepare(calls);
  blind.state.payError = new PaymentFailedError("refused", paymentHash);
  await blind.client.commit(second.accAbstOpK1, 0);
  blind.state.lookupError = true;
  await assert.rejects(blind.client.commit(second.accAbstOpK1, 0), signedOnly);
});
test("errors before any signature request keep their text", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.lookupError = true;
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), /private-error/);
  assert.equal(state.signs, 1);
});

test("128 completed operations, reverted ones included, do not block prepare", async t => {
  const vault = await setup(t);
  for (let index = 0; index < 128; index++) await complete(vault, nth(index), index % 2 === 0);
  assert.ok((await vault.client.prepare(nth(128))).accAbstOpK1);
});
test("128 unsigned unexpired operations block prepare", async t => {
  const { client, state } = await setup(t);
  await unresolved(client, 128);
  await assert.rejects(client.prepare(nth(128)), CAPACITY);
  assert.equal(state.signs, 1);
  assert.equal(state.payments, 0);
});
test("128 signed unsettled operations keep their places after expiry", async t => {
  const { client, state } = await setup(t);
  const failures = [undefined, new Error("timeout"), new PaymentFailedError("refused", paymentHash)];
  const statuses = new Set();
  for (let index = 0; index < 128; index++) {
    const plan = await client.prepare(nth(index));
    state.paymentStatus = { status: "none" };
    state.payError = failures[index % 3];
    statuses.add((await client.commit(plan.accAbstOpK1, 0)).status);
  }
  assert.deepEqual([...statuses], ["pending", "payment_unknown", "payment_failed"]);
  later(t);
  await assert.rejects(client.prepare(nth(128)), CAPACITY);
  aged(t, 36);
  state.paymentStatus = { status: "failed" };
  const plans = await Promise.all(Array.from({ length: 4 }, (_, index) => client.prepare(nth(200 + index))));
  assert.equal(plans.length, 4);
});
const DROPPED = /expired unpaid.*not signed or paid again/;
const aged = (t, minutes) => {
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + minutes * 60_000);
};
async function signedUnpaid({ client, state }, wanted = calls, error = new PaymentFailedError("refused", paymentHash)) {
  const plan = await client.prepare(wanted);
  state.paymentStatus = { status: "none" };
  state.payError = error;
  await client.commit(plan.accAbstOpK1, 0).catch(() => {});
  state.payError = undefined;
  return plan;
}
for (const [name, error, status, dropped] of [
  ["a definite failure", new PaymentFailedError("refused", paymentHash), { status: "failed" }, true],
  ["a payment never recorded", new PaymentFailedError("refused", paymentHash), { status: "none" }, true],
  ["an unknown payment that finally failed", new Error("timeout"), { status: "failed" }, true],
  ["an unknown payment with no record", new Error("timeout"), { status: "none" }, false],
  ["a pending payment", new Error("timeout"), { status: "pending" }, false],
  ["an invoice paid elsewhere", new PaymentFailedError("refused", paymentHash), { status: "succeeded", sentSat: 11, routingFeeSat: 1 }, false],
  ["a failed lookup", new PaymentFailedError("refused", paymentHash), undefined, false],
]) {
  test(`a signed batch after 35 minutes: ${name} ${dropped ? "is dropped" : "is kept"}`, async t => {
    const vault = await setup(t);
    const { client, state } = vault;
    const plan = await signedUnpaid(vault, calls, error);
    aged(t, 36);
    if (status) state.paymentStatus = status;
    else state.lookupError = true;
    assert.ok((await client.prepare(nth(1))).accAbstOpK1);
    state.lookupError = false;
    const signs = state.signs, payments = state.payments;
    const outcome = await client.commit(plan.accAbstOpK1, 0).then(result => result.status, reason => reason.message);
    if (dropped) assert.match(outcome, DROPPED);
    else assert.doesNotMatch(outcome, DROPPED);
    assert.equal(state.signs, signs);
    assert.equal(state.payments, payments);
  });
}
test("a signed batch is kept before 35 minutes", async t => {
  const vault = await setup(t);
  const plan = await signedUnpaid(vault);
  aged(t, 34);
  vault.state.paymentStatus = { status: "failed" };
  await vault.client.prepare(nth(1));
  await assert.rejects(vault.client.commit(plan.accAbstOpK1, 0), MAY_EXECUTE);
});
test("a batch whose signature request failed is dropped after 35 minutes", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.signError = new Error("timeout");
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), MAY_EXECUTE);
  state.signError = undefined;
  aged(t, 36);
  await client.prepare(nth(1));
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), DROPPED);
});
test("a busy signed batch is not dropped", async t => {
  const vault = await setup(t);
  const { client, state, phoenixd } = vault;
  const plan = await signedUnpaid(vault);
  const lookup = phoenixd.getOutgoingByHash;
  let release, joined;
  const gate = new Promise(resolve => { release = resolve; });
  phoenixd.getOutgoingByHash = async hash => {
    phoenixd.getOutgoingByHash = lookup;
    await gate;
    return lookup(hash);
  };
  joined = client.commit(plan.accAbstOpK1, 0).catch(reason => reason.message);
  aged(t, 36);
  state.paymentStatus = { status: "failed" };
  await client.prepare(nth(1));
  release();
  assert.doesNotMatch(await joined, DROPPED);
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), MAY_EXECUTE);
});
test("a dropped operation cannot be prepared again, with a new fee invoice either", async t => {
  const vault = await setup(t);
  await signedUnpaid(vault);
  aged(t, 36);
  vault.state.paymentStatus = { status: "failed" };
  vault.state.preparePatch = {};
  const signs = vault.state.signs;
  await assert.rejects(vault.client.prepare(calls), DROPPED);
  assert.equal(vault.state.signs, signs);
});
test("parallel prepares near the limit do not exceed it", async t => {
  const { client, state } = await setup(t);
  await unresolved(client, 127);
  const results = await Promise.allSettled([127, 128, 129].map(index => client.prepare(nth(index))));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  for (const result of results.filter(result => result.status === "rejected")) assert.match(result.reason.message, CAPACITY);
  assert.equal(state.signs, 1);
  assert.equal(state.payments, 0);
});
test("a completed operation cannot be prepared again, with the same or a new fee invoice", async t => {
  const vault = await setup(t);
  const plan = await complete(vault, calls);
  const invoice = vault.state.lastPrepared.feeInvoiceLn;
  vault.state.paymentStatus = { status: "none" };
  vault.state.preparePatch = { feeInvoiceLn: invoice };
  await assert.rejects(vault.client.prepare(calls), COMPLETED);
  vault.state.preparePatch = {};
  vault.state.invoicePatch = { paymentHash: "12".repeat(32) };
  await assert.rejects(vault.client.prepare(calls), COMPLETED);
  assert.notEqual(vault.state.lastPrepared.feeInvoiceLn, invoice);
  await assert.rejects(vault.client.commit(`0x${plan.accAbstOpK1.toUpperCase()}`, 0), COMPLETED);
  assert.equal(vault.state.signs, 2);
  assert.equal(vault.state.payments, 1);
});
test("a prepare in flight while its operation completes is refused", async t => {
  const { client, state, phoenixd } = await setup(t);
  const plan = await client.prepare(calls);
  const decode = phoenixd.decodeInvoice;
  const gate = Promise.withResolvers();
  const reached = Promise.withResolvers();
  phoenixd.decodeInvoice = async invoice => {
    reached.resolve();
    await gate.promise;
    return decode(invoice);
  };
  const again = client.prepare(calls);
  const refused = assert.rejects(again, COMPLETED);
  await reached.promise;
  state.receiptRows = [receipt(plan.userOpHash)];
  await client.commit(plan.accAbstOpK1, 0);
  gate.resolve();
  await refused;
  assert.equal(state.signs, 2);
  assert.equal(state.payments, 1);
});
test("a commit that joins during the receipt audit gets the result; a later one is refused", async t => {
  const { client, state } = await setup(t);
  const plan = await client.prepare(calls);
  state.receiptRows = [receipt(plan.userOpHash)];
  const audit = client.audit.bind(client);
  let joined;
  client.audit = async event => {
    if (event.type === "commit.receipt") joined = client.commit(plan.accAbstOpK1, 0);
    await audit(event);
  };
  const first = await client.commit(plan.accAbstOpK1, 0);
  assert.deepEqual(await joined, first);
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), COMPLETED);
  assert.equal(state.signs, 2);
  assert.equal(state.payments, 1);
});
test("an operation that settles on a later commit frees its place", async t => {
  const { client, state } = await setup(t);
  const [plan] = await unresolved(client, 128);
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "pending");
  await assert.rejects(client.prepare(nth(128)), CAPACITY);
  state.receiptRows = [receipt(plan.userOpHash)];
  assert.equal((await client.commit(plan.accAbstOpK1, 0)).status, "committed");
  assert.ok((await client.prepare(nth(128))).accAbstOpK1);
  await assert.rejects(client.prepare(nth(129)), CAPACITY);
  assert.equal(state.payments, 1);
});
test("a failed receipt audit keeps the result, frees the place and remembers the operation", async t => {
  const { client, state } = await setup(t);
  const [plan] = await unresolved(client, 128);
  state.receiptRows = [receipt(plan.userOpHash)];
  const audit = client.audit.bind(client);
  client.audit = async event => {
    if (event.type === "commit.receipt") throw new Error("disk full");
    await audit(event);
  };
  t.mock.method(console, "error", () => {});
  const first = await client.commit(plan.accAbstOpK1, 0);
  assert.equal(first.status, "committed");
  assert.equal(console.error.mock.callCount(), 1);
  await assert.rejects(client.commit(plan.accAbstOpK1, 0), COMPLETED);
  await assert.rejects(client.prepare(nth(0)), COMPLETED);
  assert.ok((await client.prepare(nth(128))).accAbstOpK1);
  assert.equal(state.signs, 2);
  assert.equal(state.payments, 1);
});
