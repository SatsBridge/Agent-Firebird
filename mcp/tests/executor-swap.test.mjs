// One bounded swap by mandate: ids, refusals, floors, limits and concurrency.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, parseAbi } from "viem";
import { AMOUNT, MINIMUM, MINUTE, QUOTE, TOOLS, world } from "./fixtures/executor.mjs";

const HOUR = 60 * MINUTE;
const gate = () => { let release; const held = new Promise(resolve => { release = resolve; }); return { held, release }; };
/** Holds a step of a process until released. */
function hold(process, name, when = () => true) {
  const { held, release } = gate();
  const reached = new Promise(seen => { process.hooks[name] = value => { if (!when(value)) return undefined; seen(); return held; }; });
  return { reached, release: () => { delete process.hooks[name]; release(); } };
}
const swapAbi = parseAbi([
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256)",
]);
/** The amountOutMinimum of the last prepared swap: approve, swap, approve. */
const floorOf = w => {
  const sent = w.server.state.requests.filter(request => request.url === "/prepare").at(-1);
  const [, inner] = decodeFunctionData({ abi: swapAbi, data: JSON.parse(new URLSearchParams(sent.body).get("calls"))[1].data }).args;
  return decodeFunctionData({ abi: swapAbi, data: inner[0] }).args[0].amountOutMinimum;
};

test("a swap buys once, and the same id returns the stored result", async t => {
  const w = await world(t);
  w.autoMine(w.p);
  const request = await w.p.request();
  const bought = w.operation(await w.p.executor.swap("dca", request, TOOLS));
  assert.deepEqual([bought.state, bought.amountIn, bought.minimumOut, bought.paymentStarted], ["bought", AMOUNT, MINIMUM, true]);
  assert.deepEqual([w.wallet.signs.length, w.wallet.pays.length], [1, 1]);
  const journal = await w.journal();
  assert.deepEqual([journal.accounts.m1.spent, journal.accounts.m1.buys, journal.accounts.m1.guaranteedOut], [AMOUNT, 1, MINIMUM]);
  await w.mandate({ max_amount: '"2000000"' });
  const again = w.operation(await w.p.executor.swap("dca", request, TOOLS));
  assert.deepEqual([again.state, again.userOpHash], ["bought", bought.userOpHash]);
  assert.equal(w.wallet.pays.length, 1);
});

test("a known id with other parameters is refused, also after its details were cut", async t => {
  const w = await world(t);
  w.autoMine(w.p);
  const request = await w.p.request();
  w.operation(await w.p.executor.swap("dca", request, TOOLS));
  const changes = [{ amountIn: "999999" }, { minOut: "1" }, { notAfter: "2099-01-01T00:00:00Z" }, { expectedRevision: "other" }];
  for (const change of changes) assert.equal(w.refused(await w.p.executor.swap("dca", { ...request, ...change }, TOOLS)), "request_mismatch");
  await w.p.executor.journal.change(state => {
    const [first] = state.operations;
    for (let i = 0; i < 205; i++) state.operations.push({ ...first, requestId: `filler-${i}` });
  });
  const journal = await w.journal();
  assert.equal(journal.operations.length, 200);
  const again = w.operation(await w.p.executor.swap("dca", request, TOOLS));
  assert.equal(again.state, "bought");
  assert.equal(w.refused(await w.p.executor.swap("dca", { ...request, amountIn: "5" }, TOOLS)), "request_mismatch");
  assert.equal(w.wallet.pays.length, 1);
});

const refusals = [
  ["mandate_off", async () => {}, { mandate: null }],
  ["mandate_invalid", w => w.mandate({ surprise: 1 })],
  ["disabled", w => w.mandate({ enabled: false })],
  ["expired", w => w.mandate({ valid_until: '"2000-01-01T00:00:00Z"' })],
  ["revision_changed", async () => {}, {}, { expectedRevision: "stale" }],
  ["not_after", async () => {}, {}, { notAfter: "2000-01-01T00:00:00Z" }],
  ["amount_above_mandate", async () => {}, {}, { amountIn: "1000001" }],
  ["budget", w => w.mandate({ total_budget: '"999999"' })],
  ["paused", w => w.p.executor.pause("dca")],
  ["quote_failed", w => { w.state.chain.down = true; }],
];
for (const [code, arrange, options = {}, patch = {}] of refusals) {
  test(`a refusal "${code}" writes nothing about the request`, async t => {
    const w = await world(t, options);
    await arrange(w);
    const revision = code === "mandate_off" || code === "mandate_invalid" ? "none" : await w.p.revision();
    const request = { requestId: "r1", expectedRevision: revision, amountIn: AMOUNT, ...patch };
    const before = await w.journal().catch(() => undefined);
    assert.equal(w.refused(await w.p.executor.swap("dca", request, TOOLS)), code);
    assert.deepEqual(await w.journal().catch(() => undefined), before);
    assert.deepEqual([w.wallet.signs.length, w.wallet.pays.length], [0, 0]);
  });
}

const prices = [
  ["rate_below_mandate", { min_rate: '{in: "1000000", out: "21000000000000"}' }, {}],
  ["min_out_above_quote", {}, { minOut: String(QUOTE + 1n) }],
];
for (const [code, mandate, patch] of prices) {
  test(`a price refusal "${code}" is stored, takes no slot, and repeats without a quote`, async t => {
    const w = await world(t, { mandate });
    const request = await w.p.request(patch);
    const refused = w.operation(await w.p.executor.swap("dca", request, TOOLS));
    assert.deepEqual([refused.state, refused.code], ["price_refused", code]);
    const journal = await w.journal();
    assert.equal(journal.accounts.m1?.nextEligibleAt ?? 0, 0);
    w.state.chain.down = true;
    const again = w.operation(await w.p.executor.swap("dca", request, TOOLS));
    assert.deepEqual([again.state, again.code], ["price_refused", code]);
    assert.equal(w.wallet.signs.length, 0);
  });
}

test("after a price refusal a new id waits, a repeat does not prolong, another mandate does not wait", async t => {
  const w = await world(t);
  await w.mandate({ id: "m2" }, "other");
  const known = await w.p.request({ minOut: String(QUOTE + 1n) });
  w.operation(await w.p.executor.swap("dca", known, TOOLS));
  const wait = await w.p.swap();
  assert.equal(w.refused(wait), "backoff");
  assert.ok(Date.parse(wait.retryAfter) > w.now());
  w.later(30_000);
  w.operation(await w.p.executor.swap("dca", known, TOOLS));
  assert.equal((await w.p.swap()).retryAfter, wait.retryAfter);
  w.autoMine(w.p);
  assert.equal(w.operation(await w.p.swap({}, "other")).state, "bought");
  w.later(30_000);
  // The backoff of "dca" is over; only the shared slot rules remain.
  assert.equal(w.operation(await w.p.swap()).state, "bought");
});

test("a price refused by the policy after preparing gives the slot and the reservation back", async t => {
  const w = await world(t);
  w.p.hooks.decide = tool => {
    Object.assign(w.p.engine.answer, tool === "prepare_swap" ? { decision: "deny", code: "swap_rate_below_floor" } : { decision: "allow", code: "" });
  };
  const refused = w.operation(await w.p.swap());
  assert.deepEqual([refused.state, refused.code], ["price_refused", "swap_rate_below_floor"]);
  assert.equal((await w.journal()).accounts.m1.nextEligibleAt, 0);
  assert.equal((await w.p.status()).reserved, "0");
});

test("another refusal after preparing frees the reservation and keeps the slot", async t => {
  const w = await world(t);
  w.state.responseStatus = 500;
  const refused = w.operation(await w.p.swap());
  assert.equal(refused.state, "refused");
  const status = await w.p.status();
  assert.deepEqual([status.reserved, status.blockedBy], ["0", undefined]);
  w.state.responseStatus = 200;
  assert.equal(w.refused(await w.p.swap()), "too_early");
});

test("the floor of the caller goes into the calldata", async t => {
  const w = await world(t);
  w.autoMine(w.p);
  const minOut = String(BigInt(MINIMUM) + 7n);
  const bought = w.operation(await w.p.swap({ minOut }));
  assert.deepEqual([bought.state, bought.minimumOut, floorOf(w)], ["bought", minOut, BigInt(minOut)]);
});

test("while one request runs, the same id is in progress and another is busy", async t => {
  const w = await world(t);
  w.autoMine(w.p);
  const request = await w.p.request();
  const other = await w.p.request();
  // The first answers come during the quote, before anything is written.
  const signing = hold(w.p, "sign");
  const running = w.p.executor.swap("dca", request, TOOLS);
  const early = await Promise.all([w.p.executor.swap("dca", request, TOOLS), w.p.executor.swap("dca", other, TOOLS)]);
  assert.deepEqual([early[0].status, w.refused(early[1])], ["in_progress", "busy"]);
  assert.equal(w.refused(await w.p.executor.swap("dca", { ...request, amountIn: "5" }, TOOLS)), "request_mismatch");
  await signing.reached;
  assert.equal((await w.p.executor.swap("dca", request, TOOLS)).status, "in_progress");
  assert.deepEqual((await w.p.sync()).settled, []);
  signing.release();
  assert.equal(w.operation(await running).state, "bought");
  assert.equal(w.server.state.requests.filter(sent => sent.url === "/prepare").length, 1);
  assert.equal(w.wallet.pays.length, 1);
});

test("new ids pass neither the interval, the budget with reservations, nor an unclosed operation", async t => {
  const w = await world(t, { mandate: { total_budget: '"2000000"' } });
  await w.mandate({ id: "m2" }, "other");
  const open = w.operation(await w.p.swap());
  assert.equal(open.state, "open");
  assert.equal(w.refused(await w.p.swap()), "open_operation");
  assert.equal(w.refused(await w.p.swap({}, "other")), "open_operation");
  const status = await w.p.status("other");
  assert.deepEqual([status.blockedBy.mandate, status.blockedBy.requestId], ["dca", open.requestId]);
  w.mine(open.userOpHash);
  assert.equal((await w.p.sync()).settled[0].state, "bought");
  assert.equal(w.refused(await w.p.swap()), "too_early");
  w.later(HOUR);
  w.autoMine(w.p, { finalized: false });
  const held = w.operation(await w.p.swap());
  assert.equal(held.state, "open");
  w.mine(held.userOpHash, { success: false, finalized: false });
  await w.mandate({ total_budget: '"2000000"', confirm: "verified" });
  const reverted = (await w.p.sync()).settled[0];
  assert.deepEqual([reverted.state, reverted.refundPending], ["reverted", true]);
  w.later(HOUR);
  assert.equal(w.refused(await w.p.swap()), "budget");
});

test("a mandate changed after status is refused before prepare", async t => {
  const w = await world(t);
  const revision = await w.p.revision();
  await w.mandate({ max_amount: '"2000000"' });
  assert.equal(w.refused(await w.p.swap({ expectedRevision: revision })), "revision_changed");
  assert.equal(w.server.state.requests.filter(sent => sent.url === "/prepare").length, 0);
});

for (const [name, change, expected] of [
  ["a changed mandate", w => w.mandate({ max_amount: '"2000000"' }), "revision_changed"],
  ["a pause", w => w.p.executor.pause("dca"), "paused"],
]) {
  test(`${name} during the signature stops the payment and keeps the operation open`, async t => {
    const w = await world(t);
    w.p.hooks.signed = () => change(w);
    const open = w.operation(await w.p.swap());
    assert.deepEqual([open.state, open.code, w.wallet.signs.length, w.wallet.pays.length], ["open", expected, 1, 0]);
    assert.equal(open.paymentStarted, undefined);
  });
  test(`${name} before the signature signs nothing and frees the reservation`, async t => {
    const w = await world(t);
    w.p.hooks.decide = tool => tool === "commit" ? change(w) : undefined;
    const refused = w.operation(await w.p.swap());
    assert.deepEqual([refused.state, refused.code, w.wallet.signs.length], ["refused", expected, 0]);
    assert.equal((await w.p.status()).reserved, "0");
  });
}

test("a policy that asks refuses the commit: there is no dialog", async t => {
  const w = await world(t);
  w.p.hooks.decide = tool => { Object.assign(w.p.engine.answer, { decision: tool === "commit" ? "ask" : "allow" }); };
  const refused = w.operation(await w.p.swap());
  assert.deepEqual([refused.state, refused.code, w.wallet.signs.length], ["refused", "approval_unavailable", 0]);
});

test("the batch of an operation is not committed by hand", async t => {
  const w = await world(t);
  const signing = hold(w.p, "sign");
  w.autoMine(w.p);
  const running = w.p.swap();
  await signing.reached;
  const k1 = w.server.state.lastPrepared.accAbstOpK1.replace(/^0x/, "");
  await assert.rejects(w.p.vault.commit(k1, 0), /executor/);
  signing.release();
  assert.equal(w.operation(await running).state, "bought");
});

test("paper moves no funds and counts apart", async t => {
  const w = await world(t, { mode: "paper" });
  const paper = w.operation(await w.p.swap());
  assert.deepEqual([paper.state, w.wallet.signs.length, w.wallet.pays.length], ["paper", 0, 0]);
  const status = await w.p.status();
  assert.deepEqual([status.paperSpent, status.spent, status.reserved], [AMOUNT, "0", "0"]);
});

test("without the spend lock nothing is swapped or paused", async t => {
  const w = await world(t);
  const second = await w.start();
  assert.equal(w.refused(await second.swap()), "spend_lock");
  await assert.rejects(second.executor.pause("dca"), error => error.code === "spend_lock");
});

test("quote and status take nothing, write nothing and sign no login", async t => {
  const w = await world(t);
  const quote = await w.p.executor.quote("dca", AMOUNT);
  assert.deepEqual([quote.expectedOut, quote.minimumOut], [String(QUOTE), MINIMUM]);
  const status = await w.p.status();
  assert.deepEqual([status.name, status.status, status.spent, status.operations], ["dca", "ok", "0", []]);
  assert.equal(typeof status.revision, "string");
  assert.deepEqual([w.wallet.logins, w.wallet.signs.length], [0, 0]);
  await assert.rejects(w.journal(), { code: "ENOENT" });
});

test("params of the mandate go to the client as written", async t => {
  const w = await world(t, { mandate: { params: "{goal: {kind: spend}, note: 7}" } });
  assert.deepEqual((await w.p.status()).params, { goal: { kind: "spend" }, note: 7 });
});

test("a pause passes while Phoenixd hangs", async t => {
  const w = await world(t);
  const lookup = hold(w.p, "lookup");
  const running = w.p.swap();
  await lookup.reached;
  await w.p.executor.pause("dca");
  assert.deepEqual((await w.p.status()).paused, ["client"]);
  lookup.release();
  await running;
  assert.equal(w.wallet.pays.length, 0);
});
