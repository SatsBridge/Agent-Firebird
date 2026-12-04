// Swap calldata against the vectors of the policy engine, and quotes against a fake Helios.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ChainVerifier } from "../dist/vault/chain.js";
import { floorOf, planSwap, quoteSwaps, swapCalls, swapsOf, WETH } from "../dist/vault/swap.js";
import { backend } from "./fixtures/vault.mjs";

const vectors = JSON.parse(await readFile(new URL("./fixtures/swap_vectors.json", import.meta.url)));
const lower = calls => calls.map(call => ({ to: call.to.toLowerCase(), value: call.value, data: call.data.toLowerCase() }));
const swapOf = vector => ({ tokenIn: vector.token_in, tokenOut: vector.token_out, amountIn: BigInt(vector.amount_in), fee: vector.fee });
const key = swap => ({ ...swap, tokenIn: swap.tokenIn.toLowerCase(), tokenOut: swap.tokenOut.toLowerCase() });
const request = { tokenIn: vectors.erc20.token_in, tokenOut: vectors.erc20.token_out, amountIn: "1000000" };

async function setup(t, quotes = []) {
  const server = await backend();
  t.after(() => server.close());
  server.state.chain.quotes = new Map(quotes);
  const chain = new ChainVerifier(`${server.base}/rpc`, { checkMs: 5000 });
  const rpc = () => server.state.requests.filter(item => item.url === "/rpc").map(item => JSON.parse(item.body));
  return { state: server.state, chain, rpc };
}

for (const name of ["erc20", "native"]) {
  test(`the ${name} swap is built byte for byte and read back`, () => {
    const vector = vectors[name];
    const calls = swapCalls(swapOf(vector), BigInt(vector.floor), BigInt(vectors.deadline));
    assert.deepEqual(lower(calls), vector.calls);
    assert.deepEqual(swapsOf(vector.calls).map(key), [swapOf(vector)]);
    assert.deepEqual(swapsOf([...vector.calls, ...vector.calls]).map(key), [swapOf(vector)]);
  });
}

test("calls that are not a swap give none", () => {
  const [, router] = vectors.erc20.calls;
  assert.deepEqual(swapsOf([{ ...router, to: vectors.usdc }]), []);
  assert.deepEqual(swapsOf([{ ...router, data: "0xdeadbeef" }, { ...router, data: "0x5ae401dc00" }]), []);
});

test("the floor is rounded up", () => {
  assert.deepEqual([floorOf(1000n, 100), floorOf(1001n, 100), floorOf(7n, 0)], [990n, 991n, 7n]);
});

test("a plan takes the best tier at one block and skips the tiers that revert", async t => {
  const { chain, rpc } = await setup(t, [[100, 900n], [3000, 1001n]]);
  const plan = await planSwap(chain, request, 100, 1_764_842_400_500);
  assert.deepEqual([plan.expectedOut, plan.minimumOut, plan.feeTier, plan.deadline, plan.quoteBlock], ["1001", "991", 3000, 1_764_843_600, "200"]);
  assert.deepEqual(plan.quotes, [{ token_in: vectors.usdc, token_out: vectors.weth, fee: 3000, amount_in: "1000000", amount_out: "1001", block: "200" }]);
  assert.deepEqual(lower(plan.calls), lower(swapCalls({ ...swapOf(vectors.erc20), fee: 3000 }, 991n, 1_764_843_600n)));
  const quoted = rpc().filter(call => call.method === "eth_call");
  assert.deepEqual(quoted.map(call => call.params[1]), Array(4).fill("0xc8"));
});

test("a native input is quoted as WETH and named native", async t => {
  const { chain, rpc } = await setup(t, [[500, 5000n]]);
  const plan = await planSwap(chain, { tokenIn: "native", tokenOut: vectors.usdc, amountIn: "1000" }, 0);
  assert.equal(plan.quotes[0].token_in, "native");
  assert.equal(plan.calls.length, 1);
  assert.equal(plan.calls[0].value, "1000");
  assert.match(rpc().find(call => call.method === "eth_call").params[0].data, new RegExp(WETH.slice(2), "i"));
});

for (const [name, quotes, patch, expected] of [
  ["no tier answers", [], {}, /no_swap_route/],
  ["the only answer is zero", [[500, 0n]], {}, /no_swap_route/],
  ["one tier fails in transport", [[100, 900n], [500, "transport"]], {}, /evm_state_unavailable/],
  ["both sides are one asset", [[500, 5n]], { tokenOut: vectors.usdc }, /two different assets/],
]) {
  test(`there is no plan when ${name}`, async t => {
    const { chain } = await setup(t, quotes);
    await assert.rejects(planSwap(chain, { ...request, ...patch }, 100), expected);
  });
}

test("a quote that reverts leaves no row, and a transport failure leaves none at all", async t => {
  const { state, chain } = await setup(t, [[500, 21n]]);
  const swap = swapOf(vectors.erc20);
  assert.deepEqual((await quoteSwaps(chain, [swap, { ...swap, fee: 100 }])).map(row => [row.fee, row.amount_out]), [[500, "21"]]);
  state.chain.quotes.set(100, "transport");
  await assert.rejects(quoteSwaps(chain, [swap, { ...swap, fee: 100 }]), /evm_state_unavailable/);
});
