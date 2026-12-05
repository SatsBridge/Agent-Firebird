// What the strategy needs of the vault client: batches of its own, a note before
// the payment, and balances without a login.
import { test } from "node:test";
import assert from "node:assert/strict";
import { WETH, world } from "./fixtures/dca.mjs";
import { calls, safeAddress } from "./fixtures/vault.mjs";

const swap = { tokenIn: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", tokenOut: WETH, amountIn: "1000000" };

test("a batch of the strategy is committed by it once", async t => {
  const w = await world(t, { plan: null });
  const { accAbstOpK1: k1 } = await w.p.vault.prepareSwap(await w.p.vault.planSwap(swap, 100), "strategy");
  assert.throws(() => w.p.vault.requireOwner(k1), /strategy/);
  w.p.vault.requireOwner(k1, "strategy");
  w.p.vault.requireOwner("00".repeat(32));
  await assert.rejects(w.p.vault.commit(k1, 0), /strategy/);
  w.wallet.payResult = "failed";
  assert.equal((await w.p.vault.commit(k1, 0, { owner: "strategy" })).status, "payment_failed");
  await assert.rejects(w.p.vault.commit(`0x${k1}`, 0, { owner: "strategy" }), /strategy/);
  assert.equal(w.wallet.pays.length, 1);
});

test("a batch by hand stays one by hand", async t => {
  const w = await world(t, { plan: null });
  const { accAbstOpK1: k1 } = await w.p.vault.prepare(calls);
  await assert.rejects(w.p.vault.commit(k1, 0, { owner: "strategy" }), /strategy/);
  assert.equal((await w.p.vault.commit(k1, 0)).status, "pending");
});

test("the payment is not sent when the note before it fails", async t => {
  const w = await world(t, { plan: null });
  const { accAbstOpK1: k1 } = await w.p.vault.prepare(calls);
  const order = [];
  await assert.rejects(w.p.vault.commit(k1, 0, { authorize: async () => { order.push("authorize"); },
    beforePayment: async () => { order.push("note"); throw new Error("disk"); } }), /Reconcile/);
  assert.deepEqual([order, w.wallet.signs.length, w.wallet.pays.length, w.p.vault.peek(k1).attempted], [["authorize", "authorize", "note"], 1, 0, false]);
});

test("holdings of a Safe are read without a login", async t => {
  const w = await world(t, { plan: null });
  const read = await w.p.vault.holdingsOf(safeAddress, [swap.tokenIn]);
  assert.deepEqual([read.native, read.tokens[0].balance, w.wallet.logins], [10n ** 18n, 10n ** 9n, 0]);
});
