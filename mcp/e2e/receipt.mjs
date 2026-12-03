import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export async function incoming(url, password, paymentHash, amountSat) {
  assert.match(paymentHash, /^[0-9a-f]{64}$/i);
  const headers = { authorization: `Basic ${Buffer.from(`:${password}`).toString("base64")}` };
  // Phoenixd may persist receipt just after the sender reports settlement.
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await fetch(`${url}/payments/incoming/${paymentHash}`, {
      headers, redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    assert.ok(response.ok || response.status === 404, `Receipt lookup HTTP ${response.status}`);
    if (response.ok) {
      const receipt = await response.json();
      if (receipt.isPaid === true) {
        assert.equal(receipt.type, "incoming_payment");
        assert.equal(receipt.paymentHash, paymentHash);
        assert.equal(receipt.receivedSat, amountSat);
        return;
      }
    }
    await delay(1000);
  }
  assert.fail(`Receiver has no settled receipt for ${paymentHash}`);
}
