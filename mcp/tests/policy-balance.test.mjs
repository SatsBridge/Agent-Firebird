// What the guard reads about balances and when.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGuard } from "../dist/policy/guard.js";
import { HASH, fakeEngine, fakePhoenixd, policyDir } from "./fixtures/policy.mjs";
import { writeFile, readFile } from "node:fs/promises";

const SAFE = `0x${"33".repeat(20)}`;
const TOKEN = "0xAbCdEf0000000000000000000000000000000001";
const IDLE = "0x2222222222222222222222222222222222222222";
const CHAIN = { block: "9", balances: { native: "1" } };
const TOOLS = ["pay_invoice", "commit", "prepare_batch"];
const calls = [{ to: TOKEN.toLowerCase(), value: "0", data: "0x" }];

async function setup(t) {
  const paths = await policyDir(t);
  const policy = await readFile(paths.config, "utf8");
  await writeFile(paths.config, policy.replace("assets:\n", `assets:\n      "${TOKEN}": {max_batch: "1", max_daily: "1"}\n      "${IDLE}": {max_batch: "1", max_daily: "1"}\n`));
  const batch = { paymentHash: HASH, feeSat: 10, paid: false, attempted: false, signed: false, safe: SAFE, userOpHash: `0x${"aa".repeat(32)}`, calls, gas: {} };
  const reads = [];
  const vault = { batch, session: { current: undefined }, requireOwner: () => {}, peek: () => ({ ...batch }),
    balances: async (safe, tokens) => { reads.push([safe, tokens]); return CHAIN; } };
  const engine = fakeEngine(), phoenixd = fakePhoenixd();
  const guard = await createGuard({ engine, phoenixd, vault, config: paths.config, stateDir: paths.state });
  t.after(() => guard.close());
  const run = (tool, kind, args) => guard.run({ tool, kind, args, tools: TOOLS }, async () => ({ status: "committed" }));
  const prepare = () => run("prepare_batch", "write", { calls });
  const commit = () => run("commit", "spend", { accAbstOpK1: HASH, waitMs: 0 });
  const seen = () => engine.calls.at(-1).snapshot.evm;
  return { vault, reads, prepare, commit, seen };
}

test("prepare_batch reads balances only if the Safe is already known", async t => {
  const { vault, reads, prepare, seen } = await setup(t);
  await prepare();
  assert.equal(seen().chain, undefined);
  assert.deepEqual(reads, []);
  vault.session.current = { address: SAFE };
  await prepare();
  assert.deepEqual(seen().chain, CHAIN);
  assert.deepEqual(reads, [[SAFE, [TOKEN]]]);
});

test("commit reads the balances of an unpaid batch only", async t => {
  const { vault, reads, commit, seen } = await setup(t);
  await commit();
  assert.deepEqual(seen().chain, CHAIN);
  assert.deepEqual(reads, [[SAFE, [TOKEN]]]);
  vault.batch.paid = true;
  await commit();
  assert.equal(seen().chain, undefined);
  assert.equal(reads.length, 1);
});
