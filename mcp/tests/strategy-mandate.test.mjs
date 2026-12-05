// The DCA mandate: the file of the operator, and the checks against it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { blockedBy, loadMandate, meetsRate, planError } from "../dist/strategy/mandate.js";

const EXAMPLE = new URL("../../strategy/dca.example.yaml", import.meta.url);
const example = await readFile(EXAMPLE, "utf8");

async function load(t, text) {
  const dir = await mkdtemp(`${tmpdir()}/firebird-mandate-`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (text !== undefined) await writeFile(`${dir}/dca.yaml`, text);
  return loadMandate(dir);
}
const mandate = async (t, text = example) => {
  const loaded = await load(t, text);
  assert.equal(loaded.status, "ok");
  return loaded.mandate;
};

test("without a file the strategy is off", async t => {
  assert.deepEqual(await load(t), { status: "off" });
  assert.deepEqual(await loadMandate("/nonexistent-firebird"), { status: "off" });
});

test("the example mandate of the repository is read", async t => {
  const found = await mandate(t);
  assert.deepEqual([found.id, found.max_amount, found.min_interval_minutes, found.total_budget, found.confirm],
    ["usdc-weth-1", "1000000", 60, "20000000", "finalized"]);
});

test("confirm is finalized unless the file says verified", async t => {
  assert.equal((await mandate(t, example.replace(/^confirm:.*\n/m, ""))).confirm, "finalized");
  assert.equal((await mandate(t, example.replace(/^confirm:.*$/m, "confirm: verified"))).confirm, "verified");
});

for (const [name, edit] of [
  ["garbage", () => "{{{"],
  ["an unknown field", text => `${text}max_slippage: 5\n`],
  ["a bad address", text => text.replace("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", "0x1c7d")],
  ["the same token twice", text => text.replace("0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14", "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238")],
  ["a zero amount", text => text.replace('max_amount: "1000000"', 'max_amount: "0"')],
  ["a zero rate", text => text.replace('out: "20000000000000"', 'out: "0"')],
  ["a zero interval", text => text.replace("min_interval_minutes: 60", "min_interval_minutes: 0")],
  ["an unknown confirm", text => text.replace(/^confirm:.*$/m, "confirm: never")],
  ["a bad date", text => text.replace(/^valid_until:.*$/m, 'valid_until: "next week"')],
  ["a missing field", text => text.replace(/^valid_until:.*\n/m, "")],
  ["an id that is no name", text => text.replace("id: usdc-weth-1", "id: __proto__")],
]) {
  test(`a mandate with ${name} is invalid`, async t => {
    assert.notEqual(edit(example), example);
    assert.deepEqual(await load(t, edit(example)), { status: "invalid" });
  });
}

test("a mandate that cannot be read is invalid, not off", async t => {
  const dir = await mkdtemp(`${tmpdir()}/firebird-mandate-`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(`${dir}/dca.yaml`);
  assert.deepEqual(await loadMandate(dir), { status: "invalid" });
});

test("a disabled or expired mandate blocks", async t => {
  const found = await mandate(t);
  const end = Date.parse(found.valid_until);
  assert.equal(blockedBy(found, end - 1), undefined);
  assert.equal(blockedBy(found, end), "expired");
  assert.equal(blockedBy({ ...found, enabled: false }, end - 1), "disabled");
});

test("a plan outside the mandate names the rule", async t => {
  const found = await mandate(t);
  const plan = { amountIn: "1000000", intervalMinutes: 60, budget: "20000000" };
  assert.equal(planError(plan, found), undefined);
  for (const [patch, error] of [
    [{ amountIn: "1000001" }, "amount_above_mandate"],
    [{ intervalMinutes: 1 }, "interval_below_mandate"],
    [{ budget: "20000001" }, "budget_above_mandate"],
    [{ budget: "999999" }, "amount_above_budget"],
  ]) assert.equal(planError({ ...plan, ...patch }, found), error);
});

test("the rate of the mandate holds at the border and not one unit below", async t => {
  const found = await mandate(t);
  assert.equal(meetsRate(found, 1_000_000n, 20_000_000_000_000n), true);
  assert.equal(meetsRate(found, 1_000_000n, 19_999_999_999_999n), false);
  assert.equal(meetsRate(found, 3n, 60_000_000n), true);
  assert.equal(meetsRate(found, 3n, 59_999_999n), false);
});

const goal = patch => `${example}\ngoal:\n${Object.entries({ kind: "spend", amount: '"20000000"', deadline: '"2026-12-12T00:00:00Z"',
  catch_up: false, priority: "price", tick_every_minutes: 5, ...patch })
  .filter(([, value]) => value !== undefined).map(([key, value]) => `  ${key}: ${value}`).join("\n")}\n`;

test("a mandate with a goal is read, and one without has none", async t => {
  assert.deepEqual((await mandate(t, goal())).goal, { kind: "spend", amount: "20000000", deadline: "2026-12-12T00:00:00Z",
    catch_up: false, priority: "price", tick_every_minutes: 5 });
  assert.equal((await mandate(t)).goal, undefined);
});

for (const [name, patch] of [
  ["a missing field", { priority: undefined }],
  ["an unknown field", { slack: 1 }],
  ["a call period of zero", { tick_every_minutes: 0 }],
  ["a call period over a day", { tick_every_minutes: 1441 }],
  ["a zero amount", { amount: '"0"' }],
  ["an unknown kind", { kind: "sell" }],
  ["a bad deadline", { deadline: '"soon"' }],
]) {
  test(`a goal with ${name} is invalid`, async t => {
    assert.deepEqual(await load(t, goal(patch)), { status: "invalid" });
  });
}
