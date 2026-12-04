import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "../dist/server.js";
import { createGuard } from "../dist/policy/guard.js";
import { Questions } from "../dist/policy/approval.js";
import { connect } from "./fixtures/mcp.mjs";
import { connectModern } from "./fixtures/modern.mjs";
import { fakeEngine, fakePhoenixd, policyDir } from "./fixtures/policy.mjs";

const PAY = { invoice: "lntb1qqq" };
const first = "aa".repeat(32);

function askingEngine(mode = "enforce") {
  const engine = fakeEngine();
  engine.digest = first;
  engine.answer = undefined;
  engine.decide = async call => {
    engine.calls.push(structuredClone(call));
    const asks = { decision: "ask", code: "ask_above", matched_by: "mcp.limits.ask_above_sat=1", reason: "needs approval", approval: { digest: engine.digest, question: "Pay 10 sat?" } };
    const granted = { decision: "allow", code: "", matched_by: asks.matched_by, reason: "approved" };
    return { decision_id: `d${engine.calls.length}`, source: "mcp.ask", mode, cost_sat: 16, ...(engine.answer ?? (call.snapshot.approved === engine.digest ? granted : asks)) };
  };
  return engine;
}

async function start(t, { mode, capabilities, approvalMs, client = connectModern } = {}) {
  const paths = await policyDir(t, mode);
  const engine = askingEngine(mode), phoenixd = fakePhoenixd();
  const guard = await createGuard({ engine, phoenixd, config: paths.config, stateDir: paths.state, approvalMs });
  t.after(() => guard.close());
  const open = () => client(t, () => createServer(phoenixd, undefined, guard), capabilities);
  const statuses = () => engine.records.map(record => [record.kind, record.status ?? "", record.decision_id]);
  const held = async () => paths.holds().catch(() => []);
  return { ...paths, ...await open(), open, engine, phoenixd, guard, statuses, held };
}

const code = result => {
  assert.equal(result.error, true, JSON.stringify(result));
  return JSON.parse(result.text).code;
};

test("an ask puts one question to the user; nothing is held or paid meanwhile", async t => {
  const { call, engine, phoenixd, statuses, held } = await start(t);
  const question = await call("pay_invoice", PAY);
  assert.equal(question.asked.message, "Pay 10 sat?");
  assert.deepEqual(question.asked.requestedSchema.required, ["approve"]);
  assert.equal(question.asked.requestedSchema.properties.approve.type, "boolean");
  assert.equal(question.asked.requestedSchema.properties.approve.title, "Yes, pay it");
  assert.ok(question.state);
  assert.deepEqual([phoenixd.state.pays.length, statuses(), await held()], [0, [], []]);
  assert.equal("approved" in engine.calls[0].snapshot, false);
});

test("an accepted question is judged again with the digest and then paid", async t => {
  const { call, open, engine, phoenixd, statuses, held } = await start(t);
  const question = await call("pay_invoice", PAY);
  // The retry may reach another server instance.
  const paid = await (await open()).reply("pay_invoice", PAY, question);
  assert.equal(paid.error, false, paid.text);
  assert.equal(engine.calls[1].snapshot.approved, first);
  assert.equal(phoenixd.state.pays.length, 1);
  assert.deepEqual(statuses(), [["intent", "", "d2"], ["outcome", "succeeded", "d2"]]);
  assert.deepEqual((await held()).map(hold => hold.status), ["settled"]);
});

for (const [name, response] of [
  ["declined", { action: "decline" }],
  ["cancelled", { action: "cancel" }],
  ["accepted without the box", { action: "accept", content: { approve: false } }],
  ["accepted without content", { action: "accept" }],
  ["accepted with a word", { action: "accept", content: { approve: "true" } }],
]) {
  test(`a question that is ${name} pays nothing and is recorded`, async t => {
    const { call, reply, phoenixd, statuses, held } = await start(t);
    const question = await call("pay_invoice", PAY);
    assert.equal(code(await reply("pay_invoice", PAY, question, response)), "approval_declined");
    assert.deepEqual([phoenixd.state.pays.length, await held()], [0, []]);
    assert.deepEqual(statuses(), [["outcome", "approval_declined", "d1"]]);
  });
}

test("an answer that comes too late is a refusal", async t => {
  const { call, reply, phoenixd, statuses } = await start(t, { approvalMs: 10 });
  const question = await call("pay_invoice", PAY);
  await delay(30);
  assert.equal(code(await reply("pay_invoice", PAY, question)), "approval_declined");
  assert.equal(phoenixd.state.pays.length, 0);
  assert.deepEqual(statuses(), [["outcome", "approval_declined", "d1"]]);
});

test("an answer counts once, for the question and the tool it was given for", async t => {
  const { call, reply, phoenixd } = await start(t);
  const commit = { accAbstOpK1: "cd".repeat(32) };
  assert.equal(code(await reply("pay_invoice", PAY, { state: "made-up" })), "approval_declined");
  assert.equal(code(await reply("pay_invoice", PAY, { state: undefined })), "approval_declined");
  const question = await call("pay_invoice", PAY);
  assert.equal(code(await reply("commit", commit, question)), "approval_declined");
  const second = await call("pay_invoice", PAY);
  await reply("pay_invoice", PAY, second);
  assert.equal(code(await reply("pay_invoice", PAY, second)), "approval_declined");
  assert.equal(phoenixd.state.pays.length, 1);
});

test("an operation that changed while the user answered is asked again", async t => {
  const { call, reply, engine, phoenixd } = await start(t);
  const question = await call("pay_invoice", PAY);
  engine.digest = "bb".repeat(32);
  const again = await reply("pay_invoice", PAY, question);
  assert.ok(again.asked);
  assert.notEqual(again.state, question.state);
  assert.equal(phoenixd.state.pays.length, 0);
  assert.equal((await reply("pay_invoice", PAY, again)).error, false);
});

test("a deny after the agreement stands", async t => {
  const { call, reply, engine, phoenixd } = await start(t);
  const question = await call("pay_invoice", PAY);
  engine.answer = { decision: "deny", code: "daily_budget", matched_by: "", reason: "over" };
  assert.equal(code(await reply("pay_invoice", PAY, question)), "daily_budget");
  assert.equal(phoenixd.state.pays.length, 0);
});

for (const [name, options] of [
  ["a client without elicitation", { capabilities: {} }],
  ["a client with URL elicitation only", { capabilities: { elicitation: { url: {} } } }],
  ["a client of the 2025 revision", { client: connect }],
]) {
  test(`${name} cannot be asked, so the spend is refused`, async t => {
    const { call, phoenixd, statuses } = await start(t, options);
    assert.equal(code(await call("pay_invoice", PAY)), "approval_unavailable");
    assert.equal(phoenixd.state.pays.length, 0);
    assert.deepEqual(statuses(), [["outcome", "approval_unavailable", "d1"]]);
  });
}

test("an elicitation capability without a mode counts as a form", async t => {
  const { call } = await start(t, { capabilities: { elicitation: {} } });
  assert.ok((await call("pay_invoice", PAY)).asked);
});

test("an ask without a question is refused", async t => {
  const { call, engine } = await start(t);
  engine.answer = { decision: "ask", code: "ask_above", matched_by: "", reason: "?" };
  assert.equal(code(await call("pay_invoice", PAY)), "approval_unavailable");
});

test("no argument of a tool can say that the user agreed", async t => {
  const { call, engine } = await start(t);
  assert.equal((await call("pay_invoice", { ...PAY, approved: first })).error, true);
  assert.equal(engine.calls.length, 0);
});

test("paper records the ask without a question and moves nothing", async t => {
  const { call, phoenixd, statuses } = await start(t, { mode: "paper" });
  const result = await call("pay_invoice", PAY);
  assert.equal(result.error, false, JSON.stringify(result));
  assert.match(result.text, /^paper: no funds moved\n.*"decision":"ask"/);
  assert.equal(phoenixd.state.pays.length, 0);
  assert.deepEqual(statuses(), [["outcome", "paper", "d1"]]);
});

test("observe runs a spend that would ask", async t => {
  const { call, phoenixd } = await start(t, { mode: "observe" });
  assert.equal((await call("pay_invoice", PAY)).error, false);
  assert.equal(phoenixd.state.pays.length, 1);
});

test("at most 100 questions wait, and the oldest go first", () => {
  const questions = new Questions(60_000);
  const states = Array.from({ length: 101 }, () => questions.add({ tool: "commit", digest: first, matchedBy: "", record: { decision_id: "d", tool: "commit" } }));
  assert.equal(questions.take(states[0]), undefined);
  assert.equal(questions.take(states[1]).late, false);
  assert.equal(questions.take(states[100]).digest, first);
});
