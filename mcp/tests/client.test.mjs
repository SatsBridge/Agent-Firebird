import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { PhoenixdClient, PaymentFailedError, PaymentUnknownError } from "../dist/phoenixd/client.js";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const client = () => new PhoenixdClient("http://phoenixd:9740", "test-password", { defaultMs: 20, payMs: 20 });
const hash = "ab".repeat(32);
const sent = { recipientAmountSat: 10, routingFeeSat: 1, paymentId: "id", paymentHash: hash, paymentPreimage: "secret" };
const stub = (body, status = 200) => {
  globalThis.fetch = async () => new Response(status === 204 ? null : JSON.stringify(body), { status });
};

test("payment success and explicit failure remain distinct", async () => {
  stub(sent);
  assert.deepEqual(await client().payInvoice("lntb1", 10), sent);
  stub({ reason: "no route" });
  await assert.rejects(client().payInvoice("lntb1"), PaymentFailedError);
});

for (const [label, respond] of [
  ["HTTP failure", async () => new Response("private upstream body", { status: 500 })],
  ["malformed success", async () => new Response("{}")],
  ["dropped connection", async () => { throw new TypeError("fetch failed"); }],
  ["timeout", async (_url, init) => new Promise((_resolve, reject) => {
    const timer = setTimeout(() => {}, 50);
    init.signal.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal.reason); });
  })],
]) {
  test(`payment ${label} is unknown and never retried`, async () => {
    let calls = 0;
    globalThis.fetch = async (...args) => { calls++; return respond(...args); };
    await assert.rejects(client().payInvoice("lntb1"), PaymentUnknownError);
    assert.equal(calls, 1);
  });
}

for (const status of [204, 404]) {
  test(`missing payment HTTP ${status} becomes none`, async () => {
    stub(null, status);
    assert.deepEqual(await client().getOutgoingByHash(hash), { status: "none" });
  });
}

for (const [fields, expected] of [
  [{ isPaid: true, completedAt: 2 }, { status: "succeeded", sentSat: 14, routingFeeSat: 4 }],
  [{ isPaid: false }, { status: "pending" }],
  [{ isPaid: false, completedAt: null }, { status: "pending" }],
  [{ isPaid: false, completedAt: 2 }, { status: "failed" }],
]) {
  test(`payment status ${JSON.stringify(fields)}`, async () => {
    stub({ type: "outgoing_payment", sent: 14, fees: 4040, ...fields });
    assert.deepEqual(await client().getOutgoingByHash(hash), expected);
  });
}

test("invalid hashes cannot change the request path", async () => {
  globalThis.fetch = () => assert.fail("must reject before fetch");
  await assert.rejects(client().getOutgoingByHash("../getbalance"));
});

test("requests authenticate, refuse redirects, and carry a timeout", async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(url.toString(), "http://phoenixd:9740/createinvoice");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, `Basic ${Buffer.from(":test-password").toString("base64")}`);
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.method, "POST");
    assert.equal(init.body.toString(), "description=a%26b&amountSat=10&expirySeconds=60&externalId=id");
    return new Response(JSON.stringify({ serialized: "lntb1", paymentHash: hash }));
  };
  await client().createInvoice({ description: "a&b", amountSat: 10, expirySeconds: 60, externalId: "id" });
});

test("upstream schema failures and lookup errors propagate", async () => {
  stub({ balanceSat: "bad" });
  await assert.rejects(client().getBalance());
  stub("failure", 500);
  await assert.rejects(client().getOutgoingByHash(hash));
});

test("history defaults, optional query fields, fee units and redaction", async () => {
  globalThis.fetch = async (url) => {
    assert.equal(url.search, "?all=true&from=1&to=20&limit=5&offset=2");
    return new Response(JSON.stringify([{
      type: "outgoing_payment", paymentId: "id", isPaid: true, sent: 14,
      fees: 4040, preimage: "secret", invoice: "secret",
    }]));
  };
  const [row] = await client().listOutgoing({ from: 1, to: 20, limit: 5, offset: 2, includeUnsuccessful: true });
  assert.equal(row.routingFeeSat, 4);
  assert.equal(row.sentSat, 14);
  assert.equal(row.preimage, undefined);
  stub(null, 204);
  assert.deepEqual(await client().listOutgoing(), []);
});

for (const status of [204, 404]) {
  test(`unknown incoming hash HTTP ${status} becomes unknown`, async () => {
    stub(null, status);
    assert.deepEqual(await client().getIncomingByHash(hash), { status: "unknown" });
  });
}

for (const [fields, expected] of [
  [{ isPaid: true, receivedSat: 10, completedAt: 2 }, { status: "paid", receivedSat: 10, completedAt: 2 }],
  [{ isPaid: true, receivedSat: 10, completedAt: null }, { status: "paid", receivedSat: 10, completedAt: undefined }],
  [{ isPaid: false, isExpired: false, receivedSat: 0, expiresAt: 5 }, { status: "pending", expiresAt: 5 }],
  [{ isPaid: false, receivedSat: 0 }, { status: "pending", expiresAt: undefined }],
  [{ isPaid: false, isExpired: true, receivedSat: 0 }, { status: "expired" }],
]) {
  test(`incoming status ${JSON.stringify(fields)} omits preimage and invoice`, async () => {
    stub({ type: "incoming_payment", preimage: "secret", invoice: "lntb1secret", description: "d", ...fields });
    const result = await client().getIncomingByHash(hash);
    assert.deepEqual(result, expected);
    assert.ok(!JSON.stringify(result).includes("secret"));
  });
}

test("incoming lookup rejects bad hashes before fetch and propagates other errors", async () => {
  globalThis.fetch = () => assert.fail("must reject before fetch");
  await assert.rejects(client().getIncomingByHash("../getbalance"));
  stub("failure", 500);
  await assert.rejects(client().getIncomingByHash(hash));
  stub({ type: "outgoing_payment", isPaid: true, receivedSat: 1 });
  await assert.rejects(client().getIncomingByHash(hash));
});

test("empty and plain-text success bodies are read as null and text", async () => {
  globalThis.fetch = async () => new Response("", { status: 200 });
  await assert.rejects(client().getBalance());
  globalThis.fetch = async () => new Response("lno1plainoffer", { status: 200 });
  assert.equal(await client().getOffer(), "lno1plainoffer");
  globalThis.fetch = async () => new Response("must have one channel", { status: 200 });
  assert.equal(await client().getLnAddress(), undefined);
});
