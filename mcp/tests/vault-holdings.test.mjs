// get_vault_balance: ETH and ERC-20 of the Safe, read through Helios.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { getAddress } from "viem";
import { VaultClient, vaultFromEnv } from "../dist/vault/client.js";
import { policyYaml } from "./fixtures/policy.mjs";
import { backend, safeAddress } from "./fixtures/vault.mjs";

const USDC = getAddress(`0x${"ab".repeat(20)}`);
const WETH = getAddress(`0x${"cd".repeat(20)}`);
const LIMITED = getAddress(`0x${"12".repeat(20)}`);
const EXTRA = getAddress(`0x${"34".repeat(20)}`);
const low = value => value.toLowerCase();
const registry = `version: 1
chain_id: 11155111
tokens:
  - {address: "${USDC}", symbol: USDC, decimals: 6}
  - {address: "${WETH}", symbol: WETH, decimals: 18}
`;

async function setup(t, { text = registry, assets = async () => [], ...overrides } = {}) {
  const server = await backend();
  const dataDir = await mkdtemp(`${tmpdir()}/firebird-holdings-`);
  const tokensFile = `${dataDir}/tokens.yaml`;
  if (text !== null) await writeFile(tokensFile, text);
  const client = new VaultClient(server.phoenixd, { base: server.base, rpc: `${server.base}/rpc`, dataDir, maxFeeSat: 100,
    timeoutMs: 5000, loginTimeoutMs: 5000, tokensFile, policyAssets: assets, ...overrides });
  t.after(async () => { client.close(); await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { chain } = server.state;
  chain.balance = 1_500_000_000_000_000_000n;
  chain.tokens.set(low(USDC), 1_500_000n).set(low(WETH), 0n);
  chain.decimals.set(low(USDC), 6).set(low(WETH), 18);
  const rpc = () => server.state.requests.filter(request => request.url === "/rpc").map(request => JSON.parse(request.body));
  return { client, server, state: server.state, chain, rpc };
}

test("ETH and registry tokens are read at one fresh block, zero balances included", async t => {
  const { client, rpc } = await setup(t);
  const { blockTime, ...result } = await client.balance();
  assert.ok(Math.abs(Date.now() / 1000 - blockTime) < 30);
  assert.deepEqual(result, { address: safeAddress, chainId: 11155111, block: "200", balanceWei: "1500000000000000000", registry: "ok",
    tokens: [{ address: USDC, listed: true, symbol: "USDC", decimals: 6, balance: "1500000", formatted: "1.5" },
      { address: WETH, listed: true, symbol: "WETH", decimals: 18, balance: "0", formatted: "0" }] });
  const reads = rpc().filter(call => ["eth_getBalance", "eth_call"].includes(call.method));
  assert.equal(reads.length, 5);
  assert.deepEqual([...new Set(reads.map(call => call.params.at(-1)))], ["0xc8"]);
  const selectors = new Set(reads.filter(call => call.method === "eth_call").map(call => call.params[0].data.slice(0, 10)));
  assert.deepEqual([...selectors].sort(), ["0x313ce567", "0x70a08231"]); // decimals, balanceOf: never symbol
});

test("policy assets and requested addresses join the registry once, without a symbol", async t => {
  const { client, chain } = await setup(t, { assets: async () => ["native", low(USDC), low(LIMITED), "not-an-address"] });
  chain.tokens.set(low(LIMITED), 5n).set(low(EXTRA), 25n);
  chain.decimals.set(low(EXTRA), 1);
  const { tokens } = await client.balance([low(WETH), low(EXTRA), EXTRA, low(LIMITED)]);
  assert.deepEqual(tokens.map(row => row.address), [USDC, WETH, LIMITED, EXTRA]);
  assert.deepEqual(tokens.slice(2), [{ address: LIMITED, listed: false, balance: "5" },
    { address: EXTRA, listed: false, decimals: 1, balance: "25", formatted: "2.5" }]);
});

test("unusable decimals of an unlisted token leave the amount in base units", async t => {
  const { client, chain } = await setup(t);
  chain.tokens.set(low(EXTRA), 25n);
  chain.decimals.set(low(EXTRA), 78);
  assert.deepEqual((await client.balance([EXTRA])).tokens.at(-1), { address: EXTRA, listed: false, balance: "25" });
});

test("a token that cannot be read is an error row, and the rest stays", async t => {
  const { client, chain } = await setup(t);
  chain.tokens.delete(low(WETH));
  const { balanceWei, tokens } = await client.balance([EXTRA]);
  assert.equal(balanceWei, "1500000000000000000");
  assert.equal(tokens[0].balance, "1500000");
  assert.deepEqual(tokens.slice(1), [{ address: WETH, listed: true, symbol: "WETH", decimals: 18, error: "balance_unavailable" },
    { address: EXTRA, listed: false, error: "balance_unavailable" }]);
});

test("a hanging token becomes an error row at the shared deadline", async t => {
  const { client, chain } = await setup(t, { chainTimeoutMs: 800 });
  chain.hangTokens.add(low(WETH));
  const started = Date.now();
  const { balanceWei, tokens } = await client.balance();
  assert.ok(Date.now() - started < 5000);
  assert.equal(balanceWei, "1500000000000000000");
  assert.equal(tokens[0].formatted, "1.5");
  assert.equal(tokens[1].error, "balance_unavailable");
  assert.equal(tokens[1].balance, undefined);
});

for (const [name, places, error] of [["other decimals on chain", 8, "decimals_mismatch"], ["unread decimals", undefined, "decimals_unavailable"]]) {
  test(`${name} of a listed token keep the balance and drop the formatted amount`, async t => {
    const { client, chain } = await setup(t);
    if (places === undefined) chain.decimals.delete(low(USDC)); else chain.decimals.set(low(USDC), places);
    assert.deepEqual((await client.balance()).tokens[0], { address: USDC, listed: true, symbol: "USDC", decimals: 6, balance: "1500000", error });
  });
}

for (const [name, text] of [["a missing", null], ["a broken", "{ not yaml"]]) {
  test(`${name} registry is reported; ETH and other addresses are still read`, async t => {
    const { client } = await setup(t, { text, assets: async () => [USDC] });
    const result = await client.balance();
    assert.equal(result.registry, "unreadable");
    assert.equal(result.balanceWei, "1500000000000000000");
    assert.deepEqual(result.tokens, [{ address: USDC, listed: false, decimals: 6, balance: "1500000", formatted: "1.5" }]);
  });
}

test("a broken registry does not stop a batch", async t => {
  const { client } = await setup(t, { text: "{ not yaml" });
  assert.ok((await client.prepare([{ to: `0x${"00".repeat(20)}`, value: "0", data: "0x" }])).accAbstOpK1);
});

test("unreadable policy assets do not hide the registry", async t => {
  const { client } = await setup(t, { assets: async () => { throw new Error("private"); } });
  assert.equal((await client.balance()).tokens.length, 2);
});

test("the configured vault reads the token assets of the policy file", async t => {
  const { chain, server } = await setup(t);
  const dir = await mkdtemp(`${tmpdir()}/firebird-env-`);
  await writeFile(`${dir}/tokens.yaml`, registry);
  await writeFile(`${dir}/policy.yaml`, policyYaml().replace("assets:\n", `assets:\n      "${LIMITED}": {max_batch: "1", max_daily: "1"}\n`));
  const env = { SATSBRIDGE_URL: server.base, EVM_RPC_URL: `${server.base}/rpc`, VAULT_DATA_DIR: dir,
    POLICY_CONFIG: `${dir}/policy.yaml`, TOKENS_CONFIG: `${dir}/tokens.yaml` };
  const old = Object.keys(env).map(key => [key, process.env[key]]);
  Object.assign(process.env, env);
  const client = vaultFromEnv(server.phoenixd);
  t.after(async () => {
    client.close();
    for (const [key, value] of old) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(dir, { recursive: true, force: true });
  });
  chain.tokens.set(low(LIMITED), 5n);
  assert.deepEqual((await client.balance()).tokens.map(row => row.address), [USDC, WETH, LIMITED]);
  await rm(`${dir}/policy.yaml`);
  assert.equal((await client.balance()).tokens.length, 2);
});

for (const [name, patch, code] of [["a stale head", { age: 301 }, /evm_state_stale/], ["Helios down", { down: true }, /evm_state_unavailable/],
  ["not Helios", { version: "Geth" }, /evm_rpc_unverified/], ["an unread ETH balance", { fail: new Set(["eth_getBalance"]) }, /evm_state_unavailable/],
  ["a hanging ETH balance", { hang: new Set(["eth_getBalance"]) }, /evm_state_unavailable/]]) {
  test(`${name} fails the tool with a fixed text`, async t => {
    const { client, chain } = await setup(t, { chainTimeoutMs: 800 });
    Object.assign(chain, patch);
    await assert.rejects(client.balance(), error => code.test(error.message) && !error.message.includes("private"));
  });
}
