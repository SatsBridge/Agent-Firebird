// The spend lock and shutdown: nothing is signed, paid or written without the lock.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createGuard } from "../dist/policy/guard.js";
import { acquireLock } from "../dist/policy/lock.js";
import { serve } from "../dist/lifecycle.js";
import { world } from "./fixtures/dca.mjs";
import { fakeEngine, fakePhoenixd, policyDir } from "./fixtures/policy.mjs";
import { feeInvoice } from "./fixtures/vault.mjs";

const TIMEOUT = { timeout: 10_000 };
const TOKEN = "test-token-0123456789";

/** The process groups of the holders of a lock file. */
function holders(path) {
  return readdirSync("/proc").filter(name => /^\d+$/.test(name)).flatMap(pid => {
    try {
      if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").startsWith(`flock\0-n\0${path}\0`)) return [];
      // Detached, so the holder leads its own group.
      return [Number(pid)];
    } catch {
      return [];
    }
  });
}

function signalHolder(path, signal) {
  for (const group of holders(path)) process.kill(-group, signal);
}

/** Pauses a step until `release` is called. */
function pause(process, name) {
  let release, reached;
  const arrived = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  process.hooks[name] = () => { reached(); return gate; };
  return { arrived, release };
}

test("P1: a commit that lost the spend lock after signing does not pay", TIMEOUT, async t => {
  const w = await world(t);
  const signed = pause(w.p, "signed");
  const tick = w.p.tick().catch(error => error);
  await signed.arrived;
  signalHolder(`${w.dir}/state/spend.lock`, "SIGKILL");
  while (w.p.guard.spendEnabled()) await delay(10);
  const second = await w.start();
  assert.equal(second.guard.spendEnabled(), true);
  const files = () => [w.journalFile, `${w.dir}/state/holds.json`].map(file => readFileSync(file, "utf8"));
  const before = files();
  signed.release();
  await tick;
  assert.equal(w.wallet.pays.length, 0, "paid without the spend lock");
  assert.deepEqual(files(), before, "state written without the spend lock");
});

test("P1: the lock is asked once more right before the payment", TIMEOUT, async t => {
  const w = await world(t);
  const { vault, guard } = w.p;
  const { accAbstOpK1 } = await vault.prepare([{ to: "0x1111111111111111111111111111111111111111", value: "1", data: "0x" }]);
  await assert.rejects(guard.run({ tool: "commit", kind: "spend", args: { accAbstOpK1, waitMs: 0 }, tools: ["commit"] },
    ({ authorize, owned }) => vault.commit(accAbstOpK1, 0, { authorize, owned, beforePayment: async () => {
      signalHolder(`${w.dir}/state/spend.lock`, "SIGKILL");
    } })), /Commit failed. Reconcile/);
  assert.deepEqual([w.wallet.signs.length, w.wallet.pays.length], [1, 0]);
});

test("P1: close keeps the spend lock until started work has ended", TIMEOUT, async t => {
  const w = await world(t);
  const signed = pause(w.p, "signed");
  const tick = w.p.tick().catch(error => error);
  await signed.arrived;
  const closed = w.p.guard.close();
  await delay(200);
  const second = await w.start();
  const taken = second.guard.spendEnabled();
  await assert.rejects(w.p.guard.run({ tool: "get_info", kind: "read", args: {}, tools: [] }, async () => assert.fail("ran")), /shutting down/);
  signed.release();
  await tick;
  await closed;
  assert.equal(taken, false, `another guard took the lock during a tick; paid ${w.wallet.pays.length}`);
});

test("P2: work that outlives the shutdown does not log in again", TIMEOUT, async t => {
  const w = await world(t);
  const decide = pause(w.p, "decide");
  const tick = w.p.tick().catch(error => error);
  await decide.arrived;
  const logins = w.wallet.logins;
  w.p.vault.end(); // what a shutdown does
  decide.release();
  await tick;
  assert.equal(w.wallet.logins, logins, "the vault session was opened again after close");
});

async function lockPath(t) {
  const dir = await mkdtemp(`${tmpdir()}/lock-`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return `${dir}/spend.lock`;
}

test("parallel checks of the lock all see the holder, and all see its loss", TIMEOUT, async t => {
  const path = await lockPath(t);
  const lock = await acquireLock(path);
  const check = () => Promise.all(Array.from({ length: 50 }, () => lock.verify()));
  assert.deepEqual([...new Set(await check())], [true]);
  signalHolder(path, "SIGKILL");
  assert.deepEqual([...new Set(await check())], [false]);
  await lock.lost;
  assert.equal(lock.held(), false);
});

test("a holder that does not answer is a lost lock, for good", TIMEOUT, async t => {
  const path = await lockPath(t);
  const lock = await acquireLock(path, { verifyMs: 200 });
  const groups = holders(path);
  t.after(() => groups.forEach(group => process.kill(-group, "SIGKILL")));
  signalHolder(path, "SIGSTOP");
  assert.equal(await lock.verify(), false);
  await lock.lost;
  signalHolder(path, "SIGCONT");
  assert.equal(await lock.verify(), false);
});

test("a release is not a loss", TIMEOUT, async t => {
  const lock = await acquireLock(await lockPath(t));
  let lost = false;
  void lock.lost.then(() => { lost = true; });
  await lock.release();
  assert.equal(await lock.verify(), false);
  assert.equal(lost, false);
});

test("a failed restore turns spending off and frees the lock", TIMEOUT, async t => {
  const paths = await policyDir(t);
  await mkdir(paths.state);
  await writeFile(`${paths.state}/holds.json`, "{");
  const guard = await createGuard({ engine: fakeEngine(), phoenixd: fakePhoenixd(), config: paths.config, stateDir: paths.state });
  t.after(() => guard.close());
  let lost = false;
  void guard.lost.then(() => { lost = true; });
  assert.equal(guard.spendEnabled(), false);
  await assert.rejects(guard.run({ tool: "pay_invoice", kind: "spend", args: { invoice: "lntb1" }, tools: ["pay_invoice"] },
    async () => assert.fail("ran")), { code: "spend_lock" });
  const other = await acquireLock(`${paths.state}/spend.lock`);
  assert.ok(other);
  await other.release();
  assert.equal(lost, false, "no restart for a lock that was given up");
});

test("a start that fails frees the spend lock", TIMEOUT, async t => {
  const paths = await policyDir(t);
  const busy = createNetServer();
  await new Promise(resolve => busy.listen(0, "127.0.0.1", resolve));
  t.after(() => busy.close());
  const guard = await createGuard({ engine: fakeEngine(), phoenixd: fakePhoenixd(), config: paths.config, stateDir: paths.state });
  t.after(() => guard.close());
  await assert.rejects(serve({ guard, createServer: () => ({}), http: { token: TOKEN, host: "127.0.0.1", port: busy.address().port } }), { code: "EADDRINUSE" });
  assert.equal(guard.spendEnabled(), false);
  const other = await acquireLock(`${paths.state}/spend.lock`);
  assert.ok(other);
  await other.release();
});

/** An MCP process on stdio with a payment in progress. */
async function paying(t, { payMs, paymentDrainMs = 5000 }) {
  const paths = await policyDir(t);
  const script = fileURLToPath(new URL("fixtures/mcp-process.mjs", import.meta.url));
  const child = spawn(process.execPath, [script, paths.config, paths.state, String(payMs), String(paymentDrainMs)]);
  t.after(() => child.kill("SIGKILL"));
  const exited = new Promise(resolve => child.once("exit", code => resolve(code)));
  const answers = new Map();
  createInterface({ input: child.stdout }).on("line", line => { const message = JSON.parse(line); answers.get(message.id)?.(message); });
  const started = new Promise(resolve => createInterface({ input: child.stderr }).on("line", line => { if (line === "paying") resolve(); }));
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const rpc = (id, method, params) => new Promise(resolve => { answers.set(id, resolve); send({ id, method, params }); });
  await rpc(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  send({ method: "notifications/initialized" });
  // The vault event stream is open from here on.
  const status = await rpc(2, "tools/call", { name: "vault_status", arguments: {} });
  assert.notEqual(status.result.isError, true, status.result.content[0].text);
  send({ id: 3, method: "tools/call", params: { name: "pay_invoice", arguments: { invoice: feeInvoice() } } });
  await started;
  const path = `${paths.state}/spend.lock`;
  const free = async () => { const lock = await acquireLock(path); await lock?.release(); return !!lock; };
  let id = 3;
  const call = tool => rpc(++id, "tools/call", { name: tool, arguments: {} });
  return { ...paths, child, exited, path, free, call };
}

for (const [name, stop] of [["EOF on stdin", child => child.stdin.end()], ["SIGTERM", child => child.kill("SIGTERM")]]) {
  test(`${name}: the process finishes a started payment under the lock, then exits`, TIMEOUT, async t => {
    const p = await paying(t, { payMs: 800 });
    stop(p.child);
    await delay(300);
    if (name === "SIGTERM") assert.match((await p.call("get_info")).result.content[0].text, /shutting down/);
    assert.equal(await p.free(), false);
    assert.equal(await p.exited, 0);
    assert.deepEqual((await p.holds()).map(hold => hold.status), ["settled"]);
    assert.equal(await p.free(), true);
  });
}

test("EOF on stdin: past the drain limit the process exits and leaves the payment to be reconciled", TIMEOUT, async t => {
  const p = await paying(t, { payMs: "never", paymentDrainMs: 600 });
  p.child.stdin.end();
  await delay(200);
  assert.equal(await p.free(), false);
  assert.equal(await p.exited, 0);
  assert.deepEqual((await p.holds()).map(hold => hold.status), ["open"]);
  await delay(100);
  assert.equal(await p.free(), true);
});

test("a lost spend lock ends the process with code 1", TIMEOUT, async t => {
  const p = await paying(t, { payMs: "never", paymentDrainMs: 600 });
  signalHolder(p.path, "SIGKILL");
  assert.equal(await p.exited, 1);
});

async function freePort() {
  const server = createNetServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

/** The same process on HTTP, with a payment in progress. */
async function payingOverHttp(t, { payMs, paymentDrainMs = 5000 }) {
  const paths = await policyDir(t);
  const port = await freePort();
  const script = fileURLToPath(new URL("fixtures/mcp-process.mjs", import.meta.url));
  const child = spawn(process.execPath, [script, paths.config, paths.state, String(payMs), String(paymentDrainMs), String(port)]);
  t.after(() => child.kill("SIGKILL"));
  const exited = new Promise(resolve => child.once("exit", code => resolve(code)));
  const started = new Promise(resolve => createInterface({ input: child.stderr }).on("line", line => { if (line === "paying") resolve(); }));
  await new Promise(resolve => createInterface({ input: child.stdout }).once("line", resolve));
  const post = (message, session) => fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(session ? { "mcp-session-id": session } : {}) } });
  const opened = await post({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  const session = opened.headers.get("mcp-session-id");
  await opened.text();
  const answer = post({ id: 2, method: "tools/call", params: { name: "pay_invoice", arguments: { invoice: feeInvoice() } } }, session)
    .then(response => response.text()).catch(() => "");
  await started;
  const path = `${paths.state}/spend.lock`;
  const free = async () => { const lock = await acquireLock(path); await lock?.release(); return !!lock; };
  return { ...paths, child, exited, path, free, answer };
}

test("HTTP, SIGTERM: the process answers a started payment, keeps the lock until then, then exits", TIMEOUT, async t => {
  const p = await payingOverHttp(t, { payMs: 800 });
  p.child.kill("SIGTERM");
  await delay(300);
  assert.equal(await p.free(), false);
  assert.match(await p.answer, /paymentId/);
  assert.equal(await p.exited, 0);
  assert.deepEqual((await p.holds()).map(hold => hold.status), ["settled"]);
});

test("HTTP, SIGTERM: past the drain limit the process exits and leaves the payment to be reconciled", TIMEOUT, async t => {
  const p = await payingOverHttp(t, { payMs: "never", paymentDrainMs: 600 });
  p.child.kill("SIGTERM");
  await delay(200);
  assert.equal(await p.free(), false);
  assert.equal(await p.exited, 0);
  assert.deepEqual((await p.holds()).map(hold => hold.status), ["open"]);
});
