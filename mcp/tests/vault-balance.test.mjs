// The balances that the policy reads through Helios before a batch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChainVerifier } from "../dist/vault/chain.js";
import { backend, safeAddress } from "./fixtures/vault.mjs";

const TOKEN = "0xabcdef0000000000000000000000000000000001";
const OTHER = "0x2222222222222222222222222222222222222222";

async function setup(t, limits) {
  const server = await backend();
  t.after(() => server.close());
  const chain = new ChainVerifier(`${server.base}/rpc`, limits);
  const rpc = () => server.state.requests.filter(request => request.url === "/rpc").map(request => JSON.parse(request.body));
  return { state: server.state, chain, rpc };
}

test("native and token balances are read at one fresh block, in base units", async t => {
  const { state, chain, rpc } = await setup(t);
  state.chain.balance = 5n;
  state.chain.tokens.set(TOKEN.toLowerCase(), 7n);
  assert.deepEqual(await chain.balances(safeAddress, [TOKEN]), { block: "200", balances: { native: "5", [TOKEN.toLowerCase()]: "7" } });
  const reads = rpc().filter(call => ["eth_getBalance", "eth_call"].includes(call.method));
  assert.deepEqual(reads.map(call => call.params.at(-1)), ["0xc8", "0xc8"]);
});

test("a balance that cannot be read is left out", async t => {
  const { state, chain } = await setup(t);
  state.chain.fail.add("eth_getBalance");
  state.chain.tokens.set(TOKEN.toLowerCase(), 0n);
  assert.deepEqual((await chain.balances(safeAddress, [TOKEN, OTHER])).balances, { [TOKEN.toLowerCase()]: "0" });
});

test("a balance that hangs is left out within the limit", async t => {
  const { state, chain } = await setup(t, { checkMs: 800 });
  state.chain.hang.add("eth_getBalance");
  state.chain.tokens.set(TOKEN.toLowerCase(), 1n);
  assert.deepEqual((await chain.balances(safeAddress, [TOKEN])).balances, { [TOKEN.toLowerCase()]: "1" });
});

for (const [name, patch] of [["a stale head", { age: 301 }], ["Helios down", { down: true }], ["not Helios", { version: "Geth" }]]) {
  test(`${name} gives no balances at all`, async t => {
    const { state, chain } = await setup(t);
    Object.assign(state.chain, patch);
    assert.equal(await chain.balances(safeAddress, []), undefined);
  });
}
