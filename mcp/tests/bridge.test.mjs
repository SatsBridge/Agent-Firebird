import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createNodeServer } from "node:http";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { check, createBridge, serve, settings } from "../dist/bridge.js";
import { startHttp } from "../dist/http.js";
import { createServer } from "../dist/server.js";
import { openGuard } from "./fixtures/policy.mjs";
import { PassThrough } from "node:stream";

const token = "bridge-token-0123456789";
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" } };
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const balance = (id, meta) => ({ jsonrpc: "2.0", id, method: "tools/call",
  params: { name: "get_balance", arguments: {}, ...(meta ? { _meta: meta } : {}) } });

async function mcp(t, options = {}) {
  const calls = [];
  const client = { getBalance: async () => { calls.push("balance"); await delay(options.slowMs ?? 0); return { balanceSat: 7, feeCreditSat: 0 }; } };
  const server = await startHttp({ createServer: activity => createServer(client, undefined, openGuard, activity),
    token, host: "127.0.0.1", port: 0, drainMs: 50, ...options });
  t.after(() => server.close());
  return { server, calls };
}

function bridge(t, port, auth = token) {
  const received = [], warnings = [];
  const made = createBridge(port, auth, { emit: message => received.push(message), warn: text => warnings.push(text) });
  t.after(() => made.close());
  const send = message => made.handle(typeof message === "string" ? message : JSON.stringify(message));
  const answer = async id => {
    for (let i = 0; i < 300; i++) {
      const found = received.find(message => message.id === id && !message.method);
      if (found) { received.splice(received.indexOf(found), 1); return found; }
      await delay(10);
    }
    throw new Error(`no answer ${id}`);
  };
  const open = async () => { send(initialize); await answer(1); send(initialized); };
  return { ...made, send, answer, open, received, warnings };
}
const sat = message => JSON.parse(message.result.content[0].text).balanceSat;

async function raw(t, handler) {
  const server = createNodeServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

test("a 2025 session goes through the bridge and is deleted on close", async t => {
  const { server } = await mcp(t, { maxSessions: 1 });
  const first = bridge(t, server.port);
  await first.open();
  first.send(balance(2));
  assert.equal(sat(await first.answer(2)), 7);
  await first.close();
  const second = bridge(t, server.port);
  await second.open();
});

test("a request of the 2026-07-28 revision needs no session", async t => {
  const { server } = await mcp(t);
  const b = bridge(t, server.port);
  b.send(balance("x", META));
  assert.equal(sat(await b.answer("x")), 7);
});

test("a session that the server has dropped is opened again; the refused call runs once", async t => {
  const { server, calls } = await mcp(t, { idleMs: 40 });
  const b = bridge(t, server.port);
  await b.open();
  await delay(150);
  b.send(balance(2));
  b.send(balance(3));
  assert.deepEqual([sat(await b.answer(2)), sat(await b.answer(3))], [7, 7]);
  assert.equal(calls.length, 2);
  assert.equal(b.received.length, 0);
});

test("a cancelled request gets no answer", async t => {
  const { server, calls } = await mcp(t, { slowMs: 200 });
  const b = bridge(t, server.port);
  await b.open();
  b.send(balance(2));
  while (!calls.length) await delay(5);
  b.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
  await delay(300);
  assert.equal(b.received.length, 0);
});

test("junk lines, a refused token and a refused notification", async t => {
  const { server } = await mcp(t);
  const b = bridge(t, server.port, "wrong");
  b.send("  not json");
  b.send("[1]");
  b.send("");
  assert.deepEqual(b.received.map(message => message.error.code), [-32700, -32600]);
  b.received.length = 0;
  b.send(balance(2));
  assert.match((await b.answer(2)).error.message, /Unauthorized/);
  b.send(initialized);
  while (!b.warnings.length) await delay(5);
  assert.match(b.warnings[0], /Unauthorized/);
});

test("no server: the request was not sent", async t => {
  const port = await raw(t, () => {});
  const closed = createNodeServer();
  await new Promise(resolve => closed.listen(0, "127.0.0.1", resolve));
  const free = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  const b = bridge(t, free);
  b.send(balance(2));
  assert.match((await b.answer(2)).error.message, /not sent/);
  b.send(initialized);
  while (!b.warnings.length) await delay(5);
  assert.ok(port);
});

test("a lost answer is an unknown outcome and the request is not repeated", async t => {
  let hits = 0;
  const port = await raw(t, (req, res) => {
    hits++;
    if (hits === 1) { req.socket.destroy(); return; }
    if (hits === 2) { res.writeHead(502).end("bad"); return; }
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const b = bridge(t, port);
  for (const [id, text] of [[2, /Outcome unknown/], [3, /HTTP 502/], [4, /Outcome unknown/]]) {
    b.send(balance(id, META));
    assert.match((await b.answer(id)).error.message, text);
  }
  assert.equal(hits, 3);
});

test("a stream is passed on message by message; U+2028 and split characters stay whole", async t => {
  const note = { jsonrpc: "2.0", method: "notifications/message", params: { text: "a\u2028\u00e9" } };
  const port = await raw(t, (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    const bytes = Buffer.from(`: hi\r\ndata:${JSON.stringify(note)}\r\n\r\ndata: junk\n\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} })}\n\n`);
    const cut = bytes.indexOf(0xa9);
    res.write(bytes.subarray(0, cut));
    setTimeout(() => res.end(bytes.subarray(cut)), 20);
  });
  const b = bridge(t, port);
  b.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "caf\u00e9", _meta: META } });
  await b.answer(2);
  assert.deepEqual(b.received, [note]);
});

test("serve moves lines between the streams and stops when the input ends", async t => {
  const { server } = await mcp(t);
  const input = new PassThrough(), output = new PassThrough(), errors = new PassThrough();
  let text = "";
  output.on("data", chunk => { text += chunk; });
  serve(server.port, token, { input, output, errors });
  input.write(`${JSON.stringify(balance(2, META))}\r\n`);
  while (!text.includes("\n")) await delay(5);
  assert.equal(sat(JSON.parse(text)), 7);
  input.end();
  await delay(20);
});

test("--check counts the tools and says why it fails", async t => {
  const { server } = await mcp(t, { maxSessions: 1 });
  assert.equal(await check(server.port, token), "ok: 30 tools");
  assert.equal(await check(server.port, token), "ok: 30 tools");
  await assert.rejects(check(server.port, "wrong"), /initialize failed: .*Unauthorized/);
});

test("settings read the token file and refuse a bad port or an empty token", () => {
  assert.deepEqual(settings({}, () => " t \n"), { port: 8790, token: "t" });
  assert.equal(settings({ MCP_PORT: "9" }, () => "t").port, 9);
  assert.throws(() => settings({}, () => " "), /token/);
  assert.throws(() => settings({ MCP_PORT: "x" }, () => "t"), /MCP_PORT/);
});

test("the command checks a running server", async t => {
  const { server } = await mcp(t);
  const dir = await mkdtemp(`${tmpdir()}/firebird-bridge-`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(`${dir}/token`, token);
  const run = (env, args) => new Promise(resolve => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/bridge.js", import.meta.url)), ...args], { env: { ...process.env, ...env } });
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { out += chunk; });
    child.stdin.end();
    child.once("close", code => resolve([code, out.trim()]));
  });
  const env = { MCP_PORT: String(server.port), MCP_TOKEN_FILE: `${dir}/token` };
  assert.deepEqual(await run(env, ["--check"]), [0, "ok: 30 tools"]);
  assert.deepEqual(await run(env, []), [0, ""]);
  const [code, out] = await run({ ...env, MCP_TOKEN_FILE: `${dir}/none` }, []);
  assert.equal(code, 1);
  assert.match(out, /ENOENT/);
});
