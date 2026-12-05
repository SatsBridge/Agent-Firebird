// The DCA tools behind the real policygate and server, against the fake backend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "../dist/server.js";
import { createGuard } from "../dist/policy/guard.js";
import { PagEngine } from "../dist/policy/engine.js";
import { Dca } from "../dist/strategy/dca.js";
import { VaultClient } from "../dist/vault/client.js";
import { authUrl } from "../dist/vault/lnurl.js";
import { binary, skip } from "./fixtures/binary.mjs";
import { eventLog } from "./fixtures/chain.mjs";
import { goalYaml, mandateYaml, PLAN, QUOTE, USDC, WETH } from "./fixtures/dca.mjs";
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
  const dca = new Dca({ guard, vault, phoenixd, config: paths.config, mandateDir: `${dataDir}/strategy`, stateDir: paths.state });
  const { call } = await connect(t, () => createServer(phoenixd, vault, guard, undefined, "full", dca));
  const { call: readOnly } = await connect(t, () => createServer(phoenixd, vault, guard, undefined, "read", dca));
  t.after(async () => { guard.close(); vault.close(); await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const ok = async (name, args) => { const result = await call(name, args); assert.equal(result.error, false, `${name}: ${result.text}`); return JSON.parse(result.text); };
  return { ...paths, dataDir, state, operations, call, readOnly, ok };
}

test("a tick buys through the real policy, and the log replays without a difference", { skip }, async t => {
  const { ok, call, state, operations, dir } = await start(t);
  assert.equal((await ok("strategy_set", PLAN)).state, "ready");
  const { tick } = await ok("strategy_tick");
  assert.equal(tick.outcome, "bought", JSON.stringify(tick));
  assert.deepEqual([operations.length, state.payments], [1, 1]);
  const report = await ok("strategy_report");
  assert.deepEqual([report.state, report.spent, report.buys], ["waiting", "1000000", 1]);
  assert.deepEqual((await ok("get_policy")).evm.spent, { [USDC.toLowerCase()]: "1000000" });
  const outside = await call("strategy_set", { ...PLAN, intervalMinutes: 1 });
  assert.deepEqual([outside.error, JSON.parse(outside.text).code], [true, "interval_below_mandate"]);
  const replay = JSON.parse(execFileSync(binary, ["replay", "--log", `${dir}/state/audit.jsonl`]).toString());
  assert.deepEqual([replay.mismatches, replay.unverifiable], [[], []]);
});

test("a purchase that the policy would ask about is refused, and nothing is signed", { skip }, async t => {
  const { ok, state, operations } = await start(t, withSwaps(', ask_above: "999999"'));
  await ok("strategy_set", PLAN);
  const { tick } = await ok("strategy_tick");
  assert.deepEqual([tick.outcome, tick.code, operations.length, state.payments], ["refused", "approval_unavailable", 0, 0]);
});

for (const [name, edit] of [
  ["a paper commit", policy => withSwaps()(policy).replace("commit: {kind: spend, max_fee_sat: 100}", "commit: {kind: spend, max_fee_sat: 100, mode: paper}")],
  ["the global paper mode", policy => withSwaps()(policy).replace("mode: enforce  #", "mode: paper  #")],
]) {
  test(`${name} records a paper tick, and a pause is still kept`, { skip }, async t => {
    const { ok, state, operations } = await start(t, edit);
    await ok("strategy_set", PLAN);
    const { tick } = await ok("strategy_tick");
    assert.deepEqual([tick.outcome, tick.mode, operations.length, state.payments], ["paper", "paper", 0, 0]);
    assert.equal((await ok("strategy_pause")).paused, true);
    assert.deepEqual((await ok("strategy_report")).paused, ["agent"]);
    assert.equal((await ok("strategy_tick")).reason, "paused");
    assert.deepEqual((await ok("strategy_resume")).paused, []);
  });
}

test("what if is accepted over MCP, also with the read token", { skip }, async t => {
  const { call, ok, dataDir, readOnly } = await start(t);
  await writeFile(`${dataDir}/strategy/dca.yaml`, mandateYaml({ goal: goalYaml() }));
  await ok("strategy_set", PLAN);
  const assume = { deadline: "2098-06-01T00:00:00Z", maxAmount: "2000000", intervalMinutes: 120 };
  assert.deepEqual((await ok("strategy_report", assume)).goal.assumed.input, assume);
  const read = await readOnly("strategy_report", assume);
  assert.deepEqual([read.error, JSON.parse(read.text).goal.assumed.assumption], [false, true]);
  assert.equal((await call("strategy_report", { intervalMinutes: 0 })).error, true);
});
