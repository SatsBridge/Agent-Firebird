// The mandate tools behind the real policygate and server, against the fake backend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "../dist/server.js";
import { createGuard } from "../dist/policy/guard.js";
import { PagEngine } from "../dist/policy/engine.js";
import { Executor } from "../dist/executor/executor.js";
import { VaultClient } from "../dist/vault/client.js";
import { authUrl } from "../dist/vault/lnurl.js";
import { binary, skip } from "./fixtures/binary.mjs";
import { eventLog } from "./fixtures/chain.mjs";
import { mandateYaml, MINIMUM, QUOTE, USDC, WETH } from "./fixtures/dca.mjs";
import { connect } from "./fixtures/mcp.mjs";
import { policyDir } from "./fixtures/policy.mjs";
import { backend, receipt, safeAddress } from "./fixtures/vault.mjs";

const SECTION = `    swaps:
      max_slippage_bps: 100
      pairs:
        - {token_in: "${USDC}", token_out: "${WETH}", min_rate: {in: "1000000", out: "20000000000000"}}
`;
const withSwaps = (limits = "") => policy => policy
  .replace("    assets:\n", `    assets:\n      "${USDC}": {max_batch: "5000000", max_daily: "10000000"${limits}}\n`)
  .replace("    gas_caps:\n", `${SECTION}    gas_caps:\n`);

async function start(t, edit = withSwaps()) {
  const paths = await policyDir(t);
  const policy = await readFile(new URL("../policygate.yaml", import.meta.url), "utf8");
  const text = edit(policy.replace("/data/policy/audit.jsonl", `${paths.state}/audit.jsonl`));
  assert.notEqual(text, policy);
  await writeFile(paths.config, text);
  const server = await backend();
  const { state } = server;
  state.chain.quotes.set(500, QUOTE);
  state.chain.tokens.set(USDC.toLowerCase(), 10n ** 9n);
  const operations = [];
  const phoenixd = {
    ...server.phoenixd, listOutgoing: async () => [],
    lnurlAuth: async lnurl => {
      if (authUrl(lnurl).pathname !== "/login") operations.push(lnurl);
      return server.phoenixd.lnurlAuth(lnurl);
    },
    payInvoice: async invoice => {
      const { userOpHash } = state.lastPrepared;
      state.receiptRows = [receipt(userOpHash)];
      state.chain.receipts.set(`0x${"ef".repeat(32)}`, eventLog({ userOpHash, sender: safeAddress }));
      return server.phoenixd.payInvoice(invoice);
    },
  };
  const dataDir = await mkdtemp(`${tmpdir()}/firebird-vault-`);
  await mkdir(`${dataDir}/strategy`);
  await writeFile(`${dataDir}/strategy/dca.yaml`, mandateYaml());
  const vault = new VaultClient(phoenixd, { base: server.base, rpc: `${server.base}/rpc`, dataDir, maxFeeSat: 100, timeoutMs: 5000, loginTimeoutMs: 5000 });
  const guard = await createGuard({ engine: new PagEngine({ binary, config: paths.config }), phoenixd, vault, config: paths.config, stateDir: paths.state });
  const executor = new Executor({ guard, vault, phoenixd, config: paths.config, mandateDir: `${dataDir}/strategy`, stateDir: paths.state, waitMs: 5000 });
  await executor.start();
  const { call } = await connect(t, () => createServer(phoenixd, vault, guard, undefined, "strategy:dca", executor));
  t.after(async () => { guard.close(); vault.close(); await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const ok = async (name, args) => { const result = await call(name, args); assert.equal(result.error, false, `${name}: ${result.text}`); return JSON.parse(result.text); };
  const swap = async (patch = {}) => ok("mandate_swap", { requestId: "r1", expectedRevision: (await ok("mandate_status", {})).revision, amountIn: "1000000", ...patch });
  return { ...paths, state, operations, call, ok, swap };
}

test("a swap by mandate passes the real policy with a raised floor, and the log replays without a difference", { skip }, async t => {
  const { ok, swap, state, operations, dir } = await start(t);
  const minOut = String(BigInt(MINIMUM) + 7n);
  assert.equal((await ok("mandate_quote", { amountIn: "1000000" })).minimumOut, MINIMUM);
  const { operation } = await swap({ minOut });
  assert.deepEqual([operation.state, operation.minimumOut], ["bought", minOut], JSON.stringify(operation));
  assert.deepEqual([operations.length, state.payments], [1, 1]);
  const status = await ok("mandate_status", {});
  assert.deepEqual([status.spent, status.buys, status.paused], ["1000000", 1, []]);
  assert.deepEqual((await ok("get_policy", {})).evm.spent, { [USDC.toLowerCase()]: "1000000" });
  assert.equal((await ok("mandate_sync", {})).settled.length, 0);
  const replay = JSON.parse(execFileSync(binary, ["replay", "--log", `${dir}/state/audit.jsonl`]).toString());
  assert.deepEqual([replay.mismatches, replay.unverifiable], [[], []]);
});

test("a swap that the policy would ask about is refused, and nothing is signed", { skip }, async t => {
  const { swap, state, operations } = await start(t, withSwaps(', ask_above: "999999"'));
  const { operation } = await swap();
  assert.deepEqual([operation.state, operation.code, operations.length, state.payments], ["refused", "approval_unavailable", 0, 0]);
});

for (const [name, edit] of [
  ["a paper commit", policy => withSwaps()(policy).replace("commit: {kind: spend, max_fee_sat: 100}", "commit: {kind: spend, max_fee_sat: 100, mode: paper}")],
  ["the global paper mode", policy => withSwaps()(policy).replace("mode: enforce  #", "mode: paper  #")],
]) {
  test(`${name} records a paper operation, and a pause is still kept`, { skip }, async t => {
    const { ok, swap, state, operations } = await start(t, edit);
    const { operation } = await swap();
    assert.deepEqual([operation.state, operation.mode, operations.length, state.payments], ["paper", "paper", 0, 0]);
    assert.equal((await ok("mandate_pause", {})).paused, true);
    assert.deepEqual((await ok("mandate_status", {})).paused, ["client"]);
    assert.equal((await swap({ requestId: "r2" })).code, "paused");
    assert.deepEqual((await ok("mandate_resume", {})).paused, []);
  });
}
