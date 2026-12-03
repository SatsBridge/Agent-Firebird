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

import { InputError, OnChainRefusedError } from "../dist/phoenixd/client.js";
const txId = "12".repeat(32);
const uuid = "84507a9e-4402-475a-8e3f-d92e1822c715";

test("invoice and offer inputs that phoenixd refuses fail before fetch", async () => {
  globalThis.fetch = () => assert.fail("must reject before fetch");
  for (const params of [{}, { description: "a", descriptionHash: hash }, { description: "x".repeat(129) }, { descriptionHash: "xyz" }]) {
    await assert.rejects(client().createInvoice(params), InputError);
  }
  await assert.rejects(client().createOffer({ amountSat: 1 }), InputError);
  await assert.rejects(client().createOffer({ description: "x".repeat(129) }), InputError);
  await assert.rejects(client().getOutgoingById("../getbalance"));
});

test("createOffer sends only given fields and accepts only an offer", async () => {
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.body.toString(), "description=d&amountSat=21");
    return new Response("lno1qgsyxjtl6luzd9t3");
  };
  assert.equal(await client().createOffer({ description: "d", amountSat: 21 }), "lno1qgsyxjtl6luzd9t3");
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.body.toString(), "");
    return new Response("<html>proxy error</html>");
  };
  await assert.rejects(client().createOffer({}), /unexpected response/);
});

test("decodeOffer keeps payer fields and drops blinded paths", async () => {
  stub({ chain: "testnet3", amount: 21000, description: "d", issuer: "i", path: [{ secret: 1 }] });
  assert.deepEqual(await client().decodeOffer("lno1x"), { chain: "testnet3", amount: 21000, description: "d", issuer: "i" });
});

for (const [method, args, path, body] of [
  ["payOffer", ["lno1x", 10, "note"], "/payoffer", "offer=lno1x&amountSat=10&message=note"],
  ["payOffer", ["lno1x"], "/payoffer", "offer=lno1x"],
  ["payLightningAddress", ["u@example.com", 10, "hi"], "/paylnaddress", "address=u%40example.com&amountSat=10&message=hi"],
  ["payLightningAddress", ["u@example.com", 10], "/paylnaddress", "address=u%40example.com&amountSat=10"],
]) {
  test(`${method} ${body} has the payinvoice outcomes`, async () => {
    globalThis.fetch = async (url, init) => {
      assert.equal(new URL(url).pathname, path);
      assert.equal(init.body.toString(), body);
      return new Response(JSON.stringify(sent));
    };
    assert.deepEqual(await client()[method](...args), sent);
    stub({ paymentHash: null, offerId: hash, reason: "offer not paid" });
    await assert.rejects(client()[method](...args), PaymentFailedError);
    stub({}, 200);
    const unknown = await client()[method](...args).catch(error => error);
    assert.ok(unknown instanceof PaymentUnknownError);
    assert.match(unknown.reconcile, /list_outgoing/);
  });
}

test("on-chain sends read plain text: a transaction ID, a refusal or an unknown outcome", async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).pathname, "/sendtoaddress");
    assert.equal(init.body.toString(), "address=tb1qx&amountSat=1000&feerateSatByte=2");
    return new Response(`${txId}\n`);
  };
  assert.deepEqual(await client().sendToAddress("tb1qx", 1000, 2), { status: "published", txId });
  // A digits-only transaction ID must not become a JSON number.
  globalThis.fetch = async () => new Response("1".repeat(64));
  assert.equal((await client().sendToAddress("tb1qx", 1, 1)).txId, "1".repeat(64));
  globalThis.fetch = async () => new Response("no channel available");
  await assert.rejects(client().sendToAddress("tb1qx", 1, 1), error => error instanceof OnChainRefusedError && error.reason === "no channel available");
  globalThis.fetch = async () => new Response("");
  await assert.rejects(client().sendToAddress("tb1qx", 1, 1), error => error.reason === "no reason given");
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  const unknown = await client().sendToAddress("tb1qx", 1, 1).catch(error => error);
  assert.ok(unknown instanceof PaymentUnknownError);
  assert.match(unknown.reconcile, /splice_out/);
});

test("bumpFee reports a child transaction, nothing to bump, or a refusal", async () => {
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.body.toString(), "feerateSatByte=5");
    return new Response(txId);
  };
  assert.deepEqual(await client().bumpFee(5), { status: "published", txId });
  globalThis.fetch = async () => new Response("either the tx is already confirmed or has a higher feerate");
  assert.equal((await client().bumpFee(5)).status, "not_needed");
  globalThis.fetch = async () => new Response("no channel available");
  await assert.rejects(client().bumpFee(5), OnChainRefusedError);
});

for (const status of [204, 404]) {
  test(`unknown payment ID HTTP ${status} becomes none`, async () => {
    stub(null, status);
    assert.deepEqual(await client().getOutgoingById(uuid), { status: "none" });
  });
}

for (const [fields, expected] of [
  [{ subType: "lightning", paymentHash: hash, isPaid: true, sent: 14, fees: 4040, completedAt: 2 },
    { status: "succeeded", subType: "lightning", paymentHash: hash, txId: undefined, sentSat: 14, feeSat: 4, completedAt: 2 }],
  [{ subType: "splice_out", txId, isPaid: true, sent: 1300, fees: 300000, completedAt: null },
    { status: "succeeded", subType: "splice_out", paymentHash: undefined, txId, sentSat: 1300, feeSat: 300, completedAt: undefined }],
  [{ isPaid: false, sent: 0, fees: 0 }, { status: "pending", subType: undefined, paymentHash: undefined, txId: undefined, sentSat: 0, feeSat: 0, completedAt: undefined }],
  [{ isPaid: false, sent: 0, fees: 0, completedAt: 3 }, { status: "failed", subType: undefined, paymentHash: undefined, txId: undefined, sentSat: 0, feeSat: 0, completedAt: 3 }],
]) {
  test(`outgoing by ID ${JSON.stringify(fields).slice(0, 60)}`, async () => {
    stub({ type: "outgoing_payment", paymentId: uuid, preimage: "secret", invoice: "secret", ...fields });
    const result = await client().getOutgoingById(uuid);
    assert.deepEqual(result, expected);
    assert.ok(!JSON.stringify(result).includes("secret"));
  });
}

test("outgoing by ID propagates other errors", async () => {
  stub("failure", 500);
  await assert.rejects(client().getOutgoingById(uuid));
});

test("incoming history sends its filters, converts fees and removes secrets", async () => {
  globalThis.fetch = async (url) => {
    assert.equal(url.search, "?all=true&from=1&to=20&limit=5&offset=2&externalId=a%26b");
    return new Response(JSON.stringify([{
      type: "incoming_payment", subType: "lightning", paymentHash: hash, preimage: "secret", invoice: "secret",
      payerKey: "02secret", externalId: "a&b", description: "d", isPaid: true, isExpired: false,
      requestedSat: 10, receivedSat: 10, fees: 1999, expiresAt: 9, completedAt: 5, createdAt: 4,
    }]));
  };
  const [row] = await client().listIncoming({ from: 1, to: 20, limit: 5, offset: 2, includeUnpaid: true, externalId: "a&b" });
  assert.deepEqual(row, { completedAt: 5, createdAt: 4, description: "d", expiresAt: 9, externalId: "a&b", feeSat: 1,
    isExpired: false, isPaid: true, payerNote: undefined, paymentHash: hash, receivedSat: 10, requestedSat: 10, subType: "lightning" });
  globalThis.fetch = async (url) => {
    assert.equal(url.search, "?all=false");
    return new Response(JSON.stringify([{ type: "incoming_payment", paymentHash: hash, isPaid: false, receivedSat: 0, fees: 0, createdAt: 1 }]));
  };
  const [bare] = await client().listIncoming();
  assert.equal(bare.isExpired, false);
  assert.equal(bare.subType, undefined);
  stub(null, 204);
  assert.deepEqual(await client().listIncoming(), []);
});

test("outgoing history carries on-chain transaction IDs", async () => {
  stub([{ type: "outgoing_payment", subType: "splice_out", paymentId: uuid, txId, isPaid: true, sent: 1300, fees: 300000 }]);
  const [row] = await client().listOutgoing();
  assert.equal(row.txId, txId);
  assert.equal(row.routingFeeSat, 300);
});
