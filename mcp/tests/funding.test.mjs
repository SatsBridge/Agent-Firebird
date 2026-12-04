import { test } from "node:test";
import assert from "node:assert/strict";
import { depositWarnings, fundingInfo } from "../dist/funding.js";

function node({ inbound = [], fees = { miningFeeSat: 406, serviceFeeSat: 1000 }, down = false } = {}) {
  const probes = [];
  return {
    probes,
    getInfo: async () => {
      if (down) throw new Error("down");
      return { channels: inbound.map(inboundLiquiditySat => ({ inboundLiquiditySat })) };
    },
    estimateLiquidityFees: async amountSat => { probes.push(amountSat); return fees; },
    getBalance: async () => ({ balanceSat: 7, feeCreditSat: 3 }),
    getOffer: async () => "lno1offer",
    getLnAddress: async () => undefined,
    getSwapInAddress: async () => ({ address: "tb1address", index: 0 }),
  };
}

test("funding info: without a channel the minimum is twice the estimate", async () => {
  const client = node();
  const info = await fundingInfo(client);
  const { notes, ...rest } = info;
  assert.deepEqual(rest, { balanceSat: 7, feeCreditSat: 3, hasChannel: false, inboundLiquiditySat: 0,
    minimumDepositSat: 2812, bolt12Offer: "lno1offer", swapInAddress: "tb1address" });
  assert.equal(notes.length, 3);
  assert.deepEqual(client.probes, [100_000]);
});

test("funding info: enough inbound liquidity needs no estimate; the null of a channel counts as zero", async () => {
  const client = node({ inbound: [60_000, null, 40_000] });
  const info = await fundingInfo({ ...client, getLnAddress: async () => "node@example.com" });
  assert.deepEqual([info.hasChannel, info.inboundLiquiditySat, info.minimumDepositSat, info.lightningAddress],
    [true, 100_000, 1, "node@example.com"]);
  assert.deepEqual(client.probes, []);
});

test("an invoice below the minimum that needs liquidity is warned about", async () => {
  const [warning, ...more] = await depositWarnings(node(), 2811);
  assert.match(warning, /2811 sat.*fee credit.*2812 sat/s);
  assert.equal(more.length, 0);
});

test("no warning at the minimum, within the inbound liquidity, or without an amount", async () => {
  assert.deepEqual(await depositWarnings(node(), 2812), []);
  const covered = node({ inbound: [2000] });
  assert.deepEqual(await depositWarnings(covered, 2000), []);
  assert.deepEqual(covered.probes, []);
  assert.deepEqual(await depositWarnings(node({ down: true }), undefined), []);
});

test("a failed estimate is said, not thrown", async () => {
  assert.match((await depositWarnings(node({ down: true }), 10))[0], /not checked/);
});
