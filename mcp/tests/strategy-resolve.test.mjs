// strategy-resolve: a person closes an unknown tick while no process can spend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createGuard } from "../dist/policy/guard.js";
import { fakeEngine, fakePhoenixd, HASH, policyDir } from "./fixtures/policy.mjs";

const OP = `0x${"ab".repeat(32)}`;
const OPEN = `0x${"12".repeat(32)}`;
const tick = (userOpHash, outcome, paymentHash = HASH) => ({ at: 1, mandateId: "m1", mode: "enforce", amountIn: "100", outcome,
  userOpHash, paymentHash, decisionId: "d7", feeSat: 10, minimumOut: "7" });

async function setup(t) {
  const paths = await policyDir(t);
  await mkdir(paths.state);
  await writeFile(`${paths.config}.control`, "{}");
  const journal = { version: 1, paused: {}, failures: 0, mandates: {}, ticks: [tick(OPEN, "open", "ef".repeat(32)), tick(OP, "unknown")] };
  await writeFile(`${paths.state}/dca.json`, JSON.stringify(journal));
  const hold = { paymentHash: HASH, tool: "commit", session: "x", decisionId: "d7", sat: 16, status: "unknown", at: Date.now() };
  await writeFile(`${paths.state}/holds.json`, JSON.stringify({ holds: [hold] }));
  const env = { ...process.env, POLICY_CONFIG: paths.config, POLICY_STATE_DIR: paths.state, VAULT_DATA_DIR: `${paths.dir}/vault`,
    POLICYGATE_BIN: fileURLToPath(new URL("fixtures/policygate-stub.mjs", import.meta.url)) };
  const script = fileURLToPath(new URL("../dist/strategy/resolve-cli.js", import.meta.url));
  const cli = (...args) => promisify(execFile)(process.execPath, [script, ...args], { env })
    .then(out => ({ code: 0, ...out }), error => error);
  const read = () => readFile(`${paths.state}/dca.json`, "utf8");
  return { ...paths, cli, read };
}

test("strategy-resolve wants a hash, a verdict and a reason", async t => {
  const { cli } = await setup(t);
  for (const args of [[], [OP, "bought"], [OP, "maybe", "why"], ["0x12", "failed", "why"], [OP, "failed", " "]]) {
    const result = await cli(...args);
    assert.equal(result.code, 2, JSON.stringify(args));
    assert.match(result.stderr, /Usage: strategy-resolve/);
  }
});

test("strategy-resolve closes only an unknown tick, and only while no process can spend", { timeout: 20_000 }, async t => {
  const { cli, read, dir, state, config } = await setup(t);
  const before = await read();
  const guard = await createGuard({ engine: fakeEngine(), phoenixd: fakePhoenixd(), config, stateDir: state });
  const locked = await cli(OP, "bought", "seen", "on chain");
  assert.deepEqual([locked.code, /Stop the mcp service/.test(locked.stderr)], [1, true]);
  guard.close();
  await new Promise(resolve => setTimeout(resolve, 200));
  for (const hash of [OPEN, `0x${"99".repeat(32)}`]) {
    const refused = await cli(hash, "failed", "no");
    assert.deepEqual([refused.code, /No unknown tick/.test(refused.stderr)], [1, true]);
  }
  assert.equal(await read(), before);

  const done = await cli(OP, "bought", "seen", "on chain");
  assert.equal(done.code, 0, done.stderr);
  const journal = JSON.parse(await read());
  assert.deepEqual([journal.ticks[1].outcome, journal.ticks[1].code, journal.mandates.m1.spent], ["bought", "resolved", "100"]);
  assert.match(done.stdout, new RegExp(`holds-cli\\.js release ${HASH}`));
  const audit = JSON.parse((await readFile(`${dir}/vault/audit.jsonl`, "utf8")).trim());
  assert.deepEqual([audit.type, audit.userOpHash, audit.verdict, audit.reason], ["strategy.resolve", OP, "bought", "seen on chain"]);
  assert.match(await readFile(`${config}.log`, "utf8"), /resolved_bought/);
});

test("strategy-resolve names no hold that is already gone, and fails on a damaged journal", { timeout: 20_000 }, async t => {
  const { cli, state } = await setup(t);
  await writeFile(`${state}/holds.json`, JSON.stringify({ holds: [] }));
  const done = await cli(OP, "failed", "invoice expired unpaid");
  assert.equal(done.code, 0, done.stderr);
  assert.doesNotMatch(done.stdout, /release/);
  await writeFile(`${state}/dca.json`, "{");
  assert.equal((await cli(OP, "failed", "again")).code, 1);
});
