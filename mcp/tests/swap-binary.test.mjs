// Swaps through the real policygate, server and vault, against a fake lnurl2evm and Helios.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "../dist/server.js";
import { createGuard } from "../dist/policy/guard.js";
import { PagEngine } from "../dist/policy/engine.js";
import { VaultClient } from "../dist/vault/client.js";
import { swapCalls } from "../dist/vault/swap.js";
import { binary, skip } from "./fixtures/binary.mjs";
import { connect } from "./fixtures/mcp.mjs";
import { policyDir } from "./fixtures/policy.mjs";
import { backend, receipt } from "./fixtures/vault.mjs";

const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
const QUOTE = 21_200_000_000_000n;
const usdcSwap = { tokenIn: USDC, tokenOut: WETH, amountIn: "1000000" };
const nativeSwap = { tokenIn: "native", tokenOut: USDC, amountIn: "1000000" };
const SECTION = `    swaps:
      max_slippage_bps: 100
      pairs:
        - {token_in: "${USDC}", token_out: "${WETH}", min_rate: {in: "1000000", out: "20000000000000"}}
        - {token_in: native, token_out: "${USDC}", min_rate: {in: "1000000", out: "900"}}
`;
const withSwaps = policy => policy
  .replace("    assets:\n", `    assets:\n      "${USDC}": {max_batch: "5000000", max_daily: "10000000"}\n`)
  .replace("    gas_caps:\n", `${SECTION}    gas_caps:\n`);

async function start(t, edit = withSwaps) {
  const paths = await policyDir(t);
  const policy = await readFile(new URL("../policygate.yaml", import.meta.url), "utf8");
  await writeFile(paths.config, edit(policy.replace("/data/policy/audit.jsonl", `${paths.state}/audit.jsonl`)));
  const server = await backend();
  server.state.chain.quotes.set(500, QUOTE);
  server.state.chain.tokens.set(USDC.toLowerCase(), 10n ** 9n);
  const phoenixd = { ...server.phoenixd, listOutgoing: async () => [] };
  const dataDir = await mkdtemp(`${tmpdir()}/firebird-vault-`);
  const vault = new VaultClient(phoenixd, { base: server.base, rpc: `${server.base}/rpc`, dataDir, maxFeeSat: 100, timeoutMs: 5000, loginTimeoutMs: 5000 });
  const guard = await createGuard({ engine: new PagEngine({ binary, config: paths.config }), phoenixd, vault, config: paths.config, stateDir: paths.state });
  const { call } = await connect(t, () => createServer(phoenixd, vault, guard));
  t.after(async () => { guard.close(); vault.close(); await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const ok = async (name, args) => { const result = await call(name, args); assert.equal(result.error, false, `${name}: ${result.text}`); return JSON.parse(result.text); };
  const refused = async (name, args) => { const result = await call(name, args); assert.equal(result.error, true, result.text); return JSON.parse(result.text).code; };
  const prepares = () => server.state.requests.filter(request => request.url === "/prepare").length;
  const commit = async plan => {
    server.state.paymentStatus = { status: "none" };
    server.state.receiptRows = [receipt(plan.userOpHash)];
    return ok("commit", { accAbstOpK1: plan.accAbstOpK1, waitMs: 0 });
  };
  return { ...paths, ...server, call, ok, refused, prepares, commit };
}
const logOf = dir => `${dir}/state/audit.jsonl`;

test("a policy without swaps refuses one before the backend is asked", { skip }, async t => {
  const { refused, state } = await start(t, policy => policy);
  assert.equal(await refused("prepare_swap", usdcSwap), "swap_disabled");
  assert.deepEqual([state.requests.filter(request => request.url !== "/rpc").length, state.signs, state.payments], [0, 0, 0]);
});

for (const [name, args, quote, expected] of [
  ["token", usdcSwap, QUOTE, { calls: 3, minimumOut: "20988000000000", spend: { [USDC.toLowerCase()]: "1000000" } }],
  ["native", nativeSwap, 1001n, { calls: 1, minimumOut: "991", spend: { native: "1000000" } }],
]) {
  test(`a ${name} swap is prepared, committed, held and replayed without a difference`, { skip }, async t => {
    const { ok, commit, state, dir } = await start(t);
    state.chain.quotes.set(500, quote);
    const plan = await ok("prepare_swap", args);
    assert.deepEqual([plan.calls.length, plan.expectedOut, plan.minimumOut, plan.feeTier, plan.quoteBlock], [expected.calls, String(quote), expected.minimumOut, 500, "200"]);
    assert.ok(Date.parse(plan.deadline) - Date.now() > 19 * 60_000);
    assert.equal((await commit(plan)).status, "committed");
    assert.equal(state.payments, 1);
    const holds = JSON.parse(await readFile(`${dir}/state/evm-holds.json`, "utf8")).holds;
    assert.deepEqual(holds.map(hold => hold.spend), [expected.spend]);
    assert.doesNotMatch(await readFile(logOf(dir), "utf8"), /"data":"0x/);
    const replay = JSON.parse(execFileSync(binary, ["replay", "--log", logOf(dir)]).toString());
    assert.deepEqual([replay.mismatches, replay.unverifiable], [[], []]);
  });
}

test("prepare_swap refuses a low rate, a wide slippage and an unlisted pair", { skip }, async t => {
  const { ok, refused, prepares, state } = await start(t);
  assert.equal(await refused("prepare_swap", { ...usdcSwap, slippageBps: 101 }), "swap_floor_too_low");
  assert.equal(await refused("prepare_swap", { tokenIn: WETH, tokenOut: USDC, amountIn: "1" }), "swap_pair_not_allowed");
  state.chain.quotes.set(500, 20_000_000_000_000n);
  assert.equal(await refused("prepare_swap", usdcSwap), "swap_rate_below_floor");
  assert.equal(prepares(), 0);
  state.chain.quotes.set(500, QUOTE);
  await ok("prepare_swap", { ...usdcSwap, slippageBps: 100 });
});

test("a commit quotes again: a moved or missing quote signs and pays nothing", { skip }, async t => {
  const { ok, refused, state, config } = await start(t);
  const plan = await ok("prepare_swap", usdcSwap);
  const args = { accAbstOpK1: plan.accAbstOpK1, waitMs: 0 };
  const signs = state.signs;
  for (const [quote, code] of [[20_900_000_000_000n, "swap_would_revert"], [21_500_000_000_000n, "swap_floor_too_low"], ["transport", "snapshot_missing"]]) {
    state.chain.quotes.set(500, quote);
    assert.equal(await refused("commit", args), code);
  }
  state.chain.quotes.set(500, QUOTE);
  await writeFile(config, (await readFile(config, "utf8")).replace(SECTION, SECTION.replace('out: "20000000000000"', 'out: "30000000000000"')));
  assert.equal(await refused("commit", args), "swap_rate_below_floor");
  assert.deepEqual([state.signs, state.payments], [signs, 0]);
});

test("a swap built by hand is judged by the same rules, also twice in one batch", { skip }, async t => {
  const { ok, refused, commit, state, dir } = await start(t);
  const swap = { tokenIn: USDC, tokenOut: WETH, amountIn: 1_000_000n, fee: 500 };
  const calls = swapCalls(swap, 21_000_000_000_000n, BigInt(Math.floor(Date.now() / 1000) + 600));
  assert.equal(await refused("prepare_batch", { calls: calls.slice(0, 2) }), "method_forbidden");
  const plan = await ok("prepare_batch", { calls: [...calls, ...calls] });
  assert.equal((await commit(plan)).status, "committed");
  assert.equal(state.payments, 1);
  assert.deepEqual((await ok("get_policy")).evm.spent, { [USDC.toLowerCase()]: "2000000" });
  assert.equal((await ok("get_policy")).evm.swaps.max_slippage_bps, 100);
  const replay = JSON.parse(execFileSync(binary, ["replay", "--log", logOf(dir)]).toString());
  assert.deepEqual([replay.mismatches, replay.unverifiable], [[], []]);
});
