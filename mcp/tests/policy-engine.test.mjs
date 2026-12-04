import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PagEngine } from "../dist/policy/engine.js";
import { policyDir } from "./fixtures/policy.mjs";

const stub = fileURLToPath(new URL("fixtures/policygate-stub.mjs", import.meta.url));
const call = { session: "s", tool: "pay_invoice", args: { invoice: "lntb1" }, snapshot: { now: 1 } };
const good = { decision: "allow", mode: "enforce", source: "mcp.allow", code: "", matched_by: "", reason: "ok", cost_sat: 3, decision_id: "abc" };

async function setup(t, control) {
  const { config } = await policyDir(t);
  await writeFile(`${config}.control`, JSON.stringify(control));
  return { config, engine: new PagEngine({ binary: stub, config, timeoutMs: 1000 }),
    log: async () => (await readFile(`${config}.log`, "utf8")).trim().split("\n").map(JSON.parse) };
}

test("the engine sends one hook payload and reads the decision", async t => {
  const { engine, log, config } = await setup(t, { stdout: JSON.stringify(good) });
  assert.deepEqual(await engine.decide(call), good);
  const [{ args, input }] = await log();
  assert.deepEqual(args, ["--host", "mcp", "--config", config]);
  assert.deepEqual(JSON.parse(input), { hook_event_name: "PreToolUse", session_id: "s", cwd: "/",
    tool_name: "mcp__firebird__pay_invoice", tool_input: { args: call.args, snapshot: call.snapshot } });
});

for (const [name, control] of [["no output", {}], ["bad JSON", { stdout: "{" }], ["an unknown decision", { stdout: JSON.stringify({ ...good, decision: "maybe" }) }],
  ["exit 1", { stdout: JSON.stringify(good), exit: 1 }], ["a timeout", { hang: true }]]) {
  test(`${name} is a deny`, async t => {
    const { engine } = await setup(t, control);
    const errors = t.mock.method(console, "error", () => {});
    const decision = await engine.decide(call);
    assert.equal(decision.decision, "deny");
    assert.equal(decision.mode, "enforce");
    assert.equal(decision.code, "engine_error");
    assert.match(errors.mock.calls[0].arguments[0], /engine_error.*pay_invoice/);
    assert.doesNotMatch(errors.mock.calls[0].arguments[0], /lntb1/);
  });
}

test("a missing binary is a deny and a failed record", async t => {
  const { config } = await setup(t, {});
  t.mock.method(console, "error", () => {});
  const engine = new PagEngine({ binary: "/nonexistent/policygate", config });
  assert.equal((await engine.decide(call)).code, "engine_error");
  assert.equal(await engine.record("intent", { decision_id: "a", tool: "commit" }), false);
});

test("record passes the fields and reports the exit code", async t => {
  const { engine, log, config } = await setup(t, {});
  assert.equal(await engine.record("outcome", { decision_id: "a", session_id: "s", tool: "commit", mode: "enforce", cost_sat: 4, status: "pending" }), true);
  const [{ args, input }] = await log();
  assert.deepEqual(args, ["record", "--kind", "outcome", "--config", config]);
  assert.deepEqual(JSON.parse(input), { decision_id: "a", session_id: "s", tool_name: "mcp__firebird__commit", mode: "enforce", cost_sat: 4, status: "pending" });
  await writeFile(`${config}.control`, JSON.stringify({ exit: 1 }));
  t.mock.method(console, "error", () => {});
  assert.equal(await engine.record("intent", { decision_id: "a", tool: "commit" }), false);
});
