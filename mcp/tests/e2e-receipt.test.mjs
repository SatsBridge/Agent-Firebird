import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { incoming } from "../e2e/receipt.mjs";

const originalFetch = globalThis.fetch;
const hash = "ab".repeat(32);
const receipt = { type: "incoming_payment", isPaid: true, paymentHash: hash, receivedSat: 10 };
afterEach(() => { globalThis.fetch = originalFetch; });

test("E2E receipt lookup requires a matching settled receiver payment", async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(url, `http://peer/payments/incoming/${hash}`);
    assert.equal(init.redirect, "error");
    assert.match(init.headers.authorization, /^Basic /);
    return Response.json(receipt);
  };
  await incoming("http://peer", "test-password", hash, 10);
});

for (const fields of [{ paymentHash: "cd".repeat(32) }, { receivedSat: 9 }, { type: "outgoing_payment" }]) {
  test(`E2E rejects a mismatched receipt ${JSON.stringify(fields)}`, async () => {
    globalThis.fetch = async () => Response.json({ ...receipt, ...fields });
    await assert.rejects(incoming("http://peer", "test-password", hash, 10));
  });
}

test("E2E waits for receiver settlement after a pending record", async () => {
  let calls = 0;
  globalThis.fetch = async () => Response.json(++calls === 1 ? { isPaid: false } : receipt);
  await incoming("http://peer", "test-password", hash, 10);
  assert.equal(calls, 2);
});

test("E2E receipt lookup fails on an authentication error", async () => {
  globalThis.fetch = async () => new Response(null, { status: 401 });
  await assert.rejects(incoming("http://peer", "wrong-password", hash, 10));
});
