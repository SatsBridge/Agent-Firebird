import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createGuard } from "../dist/policy/guard.js";
import { InputError, PaymentFailedError, PaymentUnknownError } from "../dist/phoenixd/client.js";
import { HASH, fakeEngine, fakePhoenixd, policyDir, policyYaml } from "./fixtures/policy.mjs";

const TOOLS = ["pay_invoice", "commit", "create_invoice", "get_info"];
const pay = invoice => ({ tool: "pay_invoice", kind: "spend", args: { invoice }, tools: TOOLS });
const commit = { tool: "commit", kind: "spend", args: { accAbstOpK1: HASH, waitMs: 0 }, tools: TOOLS };

async function setup(t, { mode, vault, now } = {}) {
  const paths = await policyDir(t, mode);
  const engine = fakeEngine(), phoenixd = fakePhoenixd();
  const guard = await createGuard({ engine, phoenixd, vault, config: paths.config, stateDir: paths.state });
  t.after(() => guard.close());
  const send = (invoice = "lntb1") => guard.run(pay(invoice), ({ args }) => phoenixd.payInvoice(args.invoice));
  return { ...paths, engine, phoenixd, guard, send };
}

test("a spend sends a full snapshot, holds, records the intent, pays and settles", async t => {
  const { engine, phoenixd, send, holds, state } = await setup(t);
  phoenixd.state.history = [
    { paymentId: "a", paymentHash: "11".repeat(32), subType: "splice_out", isPaid: true, sentSat: 40 },
    { paymentId: "b", paymentHash: "22".repeat(32), subType: undefined, isPaid: true, sentSat: 2 },
    { paymentId: "c", paymentHash: "33".repeat(32), subType: "auto_liquidity", isPaid: true, sentSat: 24000 },
    { paymentId: "d", paymentHash: "44".repeat(32), subType: "manual_liquidity", isPaid: true, sentSat: 900 },
  ];
  await send("  lightning:lntb1 ");
  const { snapshot, args, tool } = engine.calls[0];
  assert.equal(tool, "pay_invoice");
  assert.deepEqual(args, { invoice: "lntb1" });
  assert.deepEqual(phoenixd.state.pays, ["lntb1"]);
  assert.equal(snapshot.node_chain, "testnet3");
  assert.deepEqual(snapshot.invoice, { chain: "testnet3", amount_msat: 10000, payment_hash: HASH });
  assert.equal(snapshot.outgoing_status, "none");
  assert.deepEqual(snapshot.spent, { session_sat: 0, daily_sat: 42, held_sat: 0 });
  assert.deepEqual(snapshot.tools, TOOLS);
  assert.deepEqual(engine.records.map(r => [r.kind, r.status ?? "", r.cost_sat]), [["intent", "", 16], ["outcome", "succeeded", 16]]);
  assert.deepEqual((await holds()).map(h => [h.status, h.sat]), [["settled", 11]]);
  assert.equal((await stat(`${state}/holds.json`)).mode & 0o777, 0o600);
  phoenixd.state.hash = "ef".repeat(32);
  await send();
  assert.deepEqual(engine.calls[1].snapshot.spent, { session_sat: 11, daily_sat: 53, held_sat: 0 });
});

test("a denied spend does not run and leaves no hold", async t => {
  const { engine, phoenixd, send, guard } = await setup(t);
  engine.answer = { decision: "deny", mode: "enforce", code: "max_payment", matched_by: "mcp.limits.max_payment_sat=100", reason: "over", cost_sat: 16 };
  await assert.rejects(send(), { code: "max_payment", matchedBy: "mcp.limits.max_payment_sat=100" });
  engine.answer = { ...engine.answer, decision: "ask" };
  await assert.rejects(send(), { code: "approval_unavailable" });
  assert.equal(phoenixd.state.pays.length, 0);
  assert.equal((await guard.describe()).spent.held_sat, 0);
});

test("an unknown outcome keeps the hold; a retry is seen as pending", async t => {
  const { engine, phoenixd, send, holds } = await setup(t);
  phoenixd.state.outcome = "unknown";
  await assert.rejects(send(), PaymentUnknownError);
  assert.deepEqual((await holds()).map(h => h.status), ["unknown"]);
  engine.answer = { ...engine.answer, decision: "deny", code: "duplicate_hash" };
  await assert.rejects(send(), { code: "duplicate_hash" });
  assert.equal(engine.calls[1].snapshot.outgoing_status, "pending");
  assert.equal(engine.calls[1].snapshot.spent.held_sat, 16);
  assert.equal((await holds()).length, 1);
  phoenixd.state.outgoing = { status: "succeeded", sentSat: 12, routingFeeSat: 2 };
  await assert.rejects(send(), { code: "duplicate_hash" });
  assert.deepEqual((await holds()).map(h => [h.status, h.sat]), [["settled", 12]]);
});

for (const [name, error] of [["a definite failure", new PaymentFailedError("no route", HASH)], ["an input error", new InputError("bad")]]) {
  test(`${name} releases the hold`, async t => {
    const { guard, holds } = await setup(t);
    await assert.rejects(guard.run(pay("lntb1"), async () => { throw error; }), error);
    assert.deepEqual(await holds(), []);
  });
}

test("a failed intent record denies and releases", async t => {
  const { engine, phoenixd, send, holds } = await setup(t);
  engine.recordOk = false;
  await assert.rejects(send(), { code: "audit_unavailable" });
  assert.equal(phoenixd.state.pays.length, 0);
  assert.deepEqual(await holds(), []);
});

test("observe runs a denied spend and counts the real spend", async t => {
  const { engine, phoenixd, send, holds } = await setup(t, { mode: "observe" });
  engine.answer = { ...engine.answer, decision: "deny", mode: "observe", code: "daily_budget" };
  await send();
  assert.equal(phoenixd.state.pays.length, 1);
  assert.deepEqual((await holds()).map(h => h.status), ["settled"]);
});

test("paper moves nothing, fills its own ledger and writes a paper outcome", async t => {
  const { engine, phoenixd, send, holds, guard } = await setup(t, { mode: "paper" });
  engine.answer = { ...engine.answer, mode: "paper" };
  const result = await send();
  assert.equal(result.paper, true);
  assert.equal(result.cost_sat, 16);
  assert.equal(result.would_call, "payinvoice");
  assert.equal((await send()).paper, true);
  assert.equal(engine.calls[1].snapshot.outgoing_status, "succeeded");
  assert.equal(engine.calls[1].snapshot.spent.session_sat, 16);
  let ran = false;
  await guard.run({ tool: "create_invoice", kind: "write", args: {}, tools: TOOLS }, async () => { ran = true; });
  assert.equal(ran, false);
  assert.equal(phoenixd.state.pays.length, 0);
  assert.ok(engine.records.every(r => r.kind === "outcome" && r.status === "paper"));
  assert.equal((await holds("paper-holds.json")).length, 1);
});

test("a decision for another ledger than the one read is refused", async t => {
  const { engine, send } = await setup(t);
  engine.answer = { ...engine.answer, mode: "paper" };
  await assert.rejects(send(), { code: "engine_error" });
});

test("a switch to paper during a call stops the signature and the payment", async t => {
  const { guard, config, holds } = await setup(t);
  await assert.rejects(guard.run(pay("lntb1"), async ({ authorize }) => {
    await writeFile(config, policyYaml("paper"));
    await authorize();
    assert.fail("ran past the check");
  }), { code: "mode_changed" });
  assert.deepEqual(await holds(), []);
});

test("an unreadable history or holds file leaves the sum out of the snapshot", async t => {
  const { engine, phoenixd, send, state } = await setup(t);
  engine.answer = { ...engine.answer, decision: "deny", code: "snapshot_missing" };
  phoenixd.listOutgoing = async () => { throw new Error("down"); };
  phoenixd.decodeInvoice = async () => { throw new Error("down"); };
  await assert.rejects(send(), { code: "snapshot_missing" });
  assert.equal(engine.calls[0].snapshot.spent, undefined);
  assert.equal(engine.calls[0].snapshot.invoice, undefined);
  await writeFile(`${state}/holds.json`, "not json");
  await assert.rejects(send(), { code: "snapshot_missing" });
});

function fakeVault() {
  const batch = { paymentHash: HASH, feeSat: 10, paid: false, attempted: false, signed: false,
    safe: `0x${"33".repeat(20)}`, userOpHash: `0x${"aa".repeat(32)}`, calls: [], gas: {} };
  return { batch, requireOwner: () => {}, peek: () => ({ ...batch }) };
}

test("commit holds by the fee hash: unknown keeps, a repeat does not count it, failure releases, payment costs 0", async t => {
  const vault = fakeVault();
  const { engine, guard, holds, phoenixd } = await setup(t, { vault });
  const run = status => guard.run(commit, async () => { vault.batch.attempted = true; if (status === "committed") vault.batch.paid = true; return { status }; });
  await run("payment_unknown");
  assert.deepEqual(engine.calls[0].snapshot.batch, { fee_paid: false });
  assert.deepEqual(engine.calls[0].snapshot.invoice, { chain: "testnet3", amount_msat: 10000, payment_hash: HASH });
  assert.deepEqual((await holds()).map(h => h.status), ["unknown"]);
  await run("payment_unknown");
  assert.equal(engine.calls[1].snapshot.spent.held_sat, 0);
  await run("payment_failed");
  assert.deepEqual(await holds(), []);
  await run("committed");
  assert.deepEqual((await holds()).map(h => [h.status, h.sat]), [["settled", 16]]);
  engine.answer = { ...engine.answer, cost_sat: 0 };
  phoenixd.state.outgoing = { status: "succeeded", sentSat: 11, routingFeeSat: 1 };
  await run("committed");
  assert.deepEqual(engine.calls[4].snapshot.batch, { fee_paid: true });
  assert.equal((await holds()).length, 1);
});

test("deploy_vault prepares before it is judged, holds by the fee hash and hands the batch to the work", async t => {
  const vault = { ...fakeVault(), prepared: 0, prepareDeploy: async () => { vault.prepared++; return HASH; } };
  const { engine, guard, holds } = await setup(t, { vault });
  const deploy = { tool: "deploy_vault", kind: "spend", args: { waitMs: 0 }, tools: TOOLS };
  let handed;
  await guard.run(deploy, async ({ batch }) => { handed = batch; vault.batch.attempted = vault.batch.paid = true; return { status: "committed" }; });
  assert.deepEqual([vault.prepared, handed], [1, HASH]);
  const { snapshot, args } = engine.calls[0];
  assert.deepEqual(args, { waitMs: 0 });
  assert.deepEqual(snapshot.batch, { fee_paid: false });
  assert.deepEqual(snapshot.invoice, { chain: "testnet3", amount_msat: 10000, payment_hash: HASH });
  assert.equal(snapshot.evm.operation, vault.batch.userOpHash);
  assert.deepEqual((await holds()).map(h => [h.tool, h.status, h.sat]), [["deploy_vault", "settled", 16]]);
  engine.answer = { ...engine.answer, decision: "deny", code: "max_fee" };
  await assert.rejects(guard.run(deploy, async () => assert.fail("ran")), { code: "max_fee" });
});

test("deploy_vault needs a vault and the spend lock before anything is prepared", async t => {
  const { guard } = await setup(t);
  const deploy = { tool: "deploy_vault", kind: "spend", args: {}, tools: TOOLS };
  await assert.rejects(guard.run(deploy, async () => assert.fail("ran")), /not configured/);
  guard.close();
  const vault = { prepareDeploy: async () => assert.fail("prepared") };
  const paths = await policyDir(t);
  const other = await createGuard({ engine: fakeEngine(), phoenixd: fakePhoenixd(), vault, config: paths.config, stateDir: paths.state });
  const third = await createGuard({ engine: fakeEngine(), phoenixd: fakePhoenixd(), vault, config: paths.config, stateDir: paths.state });
  t.after(() => { other.close(); third.close(); });
  await assert.rejects(third.run(deploy, async () => assert.fail("ran")), { code: "spend_lock" });
});

test("commit that throws releases only if no payment was requested", async t => {
  const vault = fakeVault();
  const { guard, holds } = await setup(t, { vault });
  await assert.rejects(guard.run(commit, async () => { throw new Error("expired"); }), /expired/);
  assert.deepEqual(await holds(), []);
  await assert.rejects(guard.run(commit, async () => { vault.batch.attempted = true; throw new Error("lost"); }), /lost/);
  assert.deepEqual((await holds()).map(h => h.status), ["unknown"]);
});

test("restore turns a hold left open into unknown and releases a failed one", async t => {
  const paths = await policyDir(t);
  await mkdir(paths.state, { recursive: true });
  const old = { tool: "pay_invoice", session: "gone", sat: 5, at: Date.now(), decisionId: "d" };
  await writeFile(`${paths.state}/holds.json`, JSON.stringify({ holds: [
    { ...old, paymentHash: "11".repeat(32), status: "open" },
    { ...old, paymentHash: "22".repeat(32), status: "unknown" },
    { ...old, paymentHash: "33".repeat(32), status: "settled", settledAt: Date.now() - 90_000_000 },
  ] }));
  const phoenixd = fakePhoenixd();
  phoenixd.getOutgoingByHash = async hash => ({ status: hash.startsWith("22") ? "failed" : "none" });
  const guard = await createGuard({ engine: fakeEngine(), phoenixd, config: paths.config, stateDir: paths.state });
  t.after(() => guard.close());
  assert.deepEqual((await paths.holds()).map(h => [h.paymentHash.slice(0, 2), h.status]), [["11", "unknown"]]);
  assert.equal((await stat(paths.state)).isDirectory(), true);
});

test("get_policy reports mode, hash, limits and what is left", async t => {
  const { guard, send, config } = await setup(t);
  await send();
  const policy = await guard.describe();
  assert.equal(policy.mode, "enforce");
  assert.match(policy.policy_hash, /^[0-9a-f]{64}$/);
  assert.equal(policy.limits.daily_budget_sat, 1000);
  assert.deepEqual(policy.remaining, { session_sat: 289, daily_sat: 989 });
  assert.equal(policy.spend_enabled, true);
  await writeFile(config, "{ not yaml");
  assert.equal((await guard.describe()).policy_hash, undefined);
});

test("only one process can spend", { timeout: 20_000 }, async t => {
  const paths = await policyDir(t);
  const script = fileURLToPath(new URL("fixtures/spender.mjs", import.meta.url));
  const children = [1, 2].map(() => spawn(process.execPath, [script, paths.config, paths.state], { stdio: ["pipe", "pipe", "inherit"] }));
  t.after(() => children.forEach(child => child.kill()));
  const results = await Promise.all(children.map(child => new Promise(resolve => createInterface({ input: child.stdout }).once("line", resolve))));
  assert.deepEqual(results.sort(), ["paid", "spend_lock"]);
  await Promise.all(children.map(child => new Promise(resolve => { child.once("exit", resolve); child.stdin.end(); })));
});

const RACE = { timeout: 10_000 };
const OTHER = "ef".repeat(32);
const gates = [];
const gate = () => { let open; const opened = new Promise(resolve => { open = resolve; }); gates.push(open); return { open, opened }; };
const write = { tool: "create_invoice", kind: "write", args: { amountSat: 1 }, tools: TOOLS };

// Invoices "a", "b" and "c" with their own hashes, so that spends can run at once.
async function racing(t, options) {
  // A test that fails must not leave a call waiting: the guard would not close.
  const alive = setInterval(() => {}, 1000);
  t.after(() => { clearInterval(alive); gates.splice(0).forEach(open => open()); });
  const all = await setup(t, options);
  all.phoenixd.decodeInvoice = async invoice => ({ chain: "testnet3", amount: 10_000, paymentHash: { b: OTHER, c: "12".repeat(32) }[invoice] ?? HASH });
  return all;
}

// The first payment history read waits and returns what there was when it began.
function hangHistory(phoenixd) {
  const started = gate(), release = gate(), list = phoenixd.listOutgoing;
  let first = true;
  phoenixd.listOutgoing = async query => {
    if (!first) return list(query);
    first = false;
    const rows = await list(query);
    started.open();
    await release.opened;
    return rows;
  };
  return { started: started.opened, release: release.open };
}

const sentFor = (engine, invoice) => engine.calls.filter(call => call.args.invoice === invoice).at(-1).snapshot;

test("a hung history holds neither a started payment nor the next calls", RACE, async t => {
  const { engine, phoenixd, guard, send } = await racing(t, { mode: "observe" });
  engine.answer = { ...engine.answer, mode: "observe" };
  const paying = gate(), paid = gate();
  const running = guard.run(pay("b"), async () => { paying.open(); await paid.opened; return { recipientAmountSat: 10, routingFeeSat: 1 }; });
  await paying.opened;
  const history = hangHistory(phoenixd);
  const hung = send("a");
  await history.started;
  await guard.run(write, async () => ({}));
  paid.open();
  await running;
  await send("c");
  assert.deepEqual(sentFor(engine, "c").spent, { session_sat: 11, daily_sat: 11, held_sat: 0 });
  history.release();
  await hung;
});

test("a switch to observe before the queue reads the node chain outside it", RACE, async t => {
  const { engine, phoenixd, guard, config } = await racing(t);
  const paying = gate(), paid = gate(), deciding = gate(), decided = gate(), asked = gate(), answered = gate();
  const running = guard.run(pay("a"), async () => { paying.open(); await paid.opened; return {}; });
  await paying.opened;
  const decide = engine.decide;
  engine.decide = async call => { if (call.tool === "prepare_batch") { deciding.open(); await decided.opened; } return decide(call); };
  const blocker = guard.run({ tool: "prepare_batch", kind: "write", args: { calls: [] }, tools: TOOLS }, async () => ({}));
  await deciding.opened;
  const read = gate(), modeOf = guard.modeOf.bind(guard);
  guard.modeOf = async tool => { const mode = await modeOf(tool); if (tool === "create_invoice") read.open(); return mode; };
  const switched = guard.run(write, async () => ({}));
  await read.opened;
  await writeFile(config, policyYaml("observe"));
  phoenixd.getInfo = async () => { asked.open(); await answered.opened; return { chain: "testnet3" }; };
  decided.open();
  await blocker;
  await asked.opened;
  paid.open();
  await running;
  answered.open();
  await switched;
  assert.equal(engine.calls.find(call => call.tool === "create_invoice").snapshot.node_chain, "testnet3");
});

test("an invoice paid after it was read as unpaid is seen as succeeded", RACE, async t => {
  const { engine, phoenixd, send } = await racing(t);
  const history = hangHistory(phoenixd);
  const late = send("a");
  await history.started;
  await send("a");
  history.release();
  await late;
  const snapshot = engine.calls.at(-1).snapshot;
  assert.equal(snapshot.outgoing_status, "succeeded");
  assert.deepEqual(snapshot.spent, { session_sat: 11, daily_sat: 11, held_sat: 0 });
});

test("a fee paid after the batch was judged unpaid is seen as paid", RACE, async t => {
  const { engine, phoenixd, guard, send } = await racing(t, { vault: fakeVault() });
  const history = hangHistory(phoenixd);
  const late = guard.run(commit, async () => ({ status: "committed" }));
  await history.started;
  await send("a");
  history.release();
  await late;
  assert.deepEqual(engine.calls.at(-1).snapshot.batch, { fee_paid: true });
});

for (const [status, cost] of [["failed", 0], ["failed", 16], ["succeeded", 0], ["succeeded", 16]]) {
  test(`a stale ${status} does not override a retry of cost ${cost}`, RACE, async t => {
    const { engine, phoenixd, guard, send, holds } = await racing(t);
    const lose = () => guard.run(pay("a"), async () => { throw new PaymentUnknownError("timeout"); });
    await assert.rejects(lose(), PaymentUnknownError);
    let reads = 0;
    phoenixd.getOutgoingByHash = async hash => ({ status: hash === HASH && !reads++ ? status : "pending", sentSat: 3 });
    const history = hangHistory(phoenixd);
    const stale = send("b");
    await history.started;
    engine.answer = { ...engine.answer, cost_sat: cost };
    await assert.rejects(lose(), PaymentUnknownError);
    engine.answer = { ...engine.answer, cost_sat: 16 };
    history.release();
    await stale;
    assert.deepEqual((await holds()).filter(h => h.paymentHash === HASH).map(h => [h.status, h.sat]), [["unknown", 16]]);
  });
}

test("a stale failed does not delete a hold that another call has settled", RACE, async t => {
  const { phoenixd, guard, send, holds } = await racing(t);
  await assert.rejects(guard.run(pay("a"), async () => { throw new PaymentUnknownError("timeout"); }), PaymentUnknownError);
  let reads = 0;
  phoenixd.getOutgoingByHash = async hash => hash !== HASH ? { status: "none" } : reads++ ? { status: "succeeded", sentSat: 3 } : { status: "failed" };
  const history = hangHistory(phoenixd);
  const stale = send("b");
  await history.started;
  await send("c");
  history.release();
  await stale;
  assert.deepEqual((await holds()).filter(h => h.paymentHash === HASH).map(h => [h.status, h.sat]), [["settled", 3]]);
});

test("a payment settled after the history was read counts in the daily sum", RACE, async t => {
  const { engine, phoenixd, send } = await racing(t);
  const history = hangHistory(phoenixd);
  const late = send("a");
  await history.started;
  await send("b");
  history.release();
  await late;
  assert.deepEqual(sentFor(engine, "a").spent, { session_sat: 11, daily_sat: 11, held_sat: 0 });
});

test("of two spends at once the second sees the hold of the first", RACE, async t => {
  const { engine, guard } = await racing(t);
  const paid = gate();
  const run = invoice => guard.run(pay(invoice), async () => { await paid.opened; return {}; });
  const both = [run("a"), run("b")];
  while (engine.calls.length < 2) await delay(5);
  paid.open();
  await Promise.all(both);
  assert.deepEqual(engine.calls.map(call => call.snapshot.spent.held_sat), [0, 16]);
});

test("without the spend lock Phoenixd is not read", RACE, async t => {
  const { state, config } = await racing(t);
  const phoenixd = fakePhoenixd();
  for (const read of ["getInfo", "decodeInvoice", "getOutgoingByHash", "listOutgoing"]) phoenixd[read] = async () => assert.fail(read);
  const other = await createGuard({ engine: fakeEngine(), phoenixd, config, stateDir: state });
  t.after(() => other.close());
  await assert.rejects(other.run(pay("a"), async () => assert.fail("ran")), { code: "spend_lock" });
});
