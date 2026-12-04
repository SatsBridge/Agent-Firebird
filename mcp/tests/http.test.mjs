import { test } from "node:test";
import assert from "node:assert/strict";
import { request as nodeRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { httpOptions, MAX_BODY_BYTES, startHttp } from "../dist/http.js";
import { createServer } from "../dist/server.js";
import { openGuard } from "./fixtures/policy.mjs";

const token = "test-token-0123456789";
const initialize = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};

function fakes() {
  const seen = [];
  const client = {
    getBalance: async () => ({ balanceSat: 7, feeCreditSat: 0 }),
    getInfo: () => new Promise(() => {}),
    payInvoice: async () => { await delay(300); seen.push("paid"); return { paymentHash: "ab".repeat(32) }; },
  };
  const vault = {
    status: async () => { seen.push("status"); return { ok: true }; },
    close: () => seen.push("close"),
  };
  return { seen, client, vault };
}

async function start(t, options = {}) {
  const { seen, client, vault } = fakes();
  const server = await startHttp({
    createServer: activity => createServer(client, vault, openGuard, activity),
    token, host: "127.0.0.1", port: 0, drainMs: 100, paymentDrainMs: 2000, ...options,
  });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.port}/mcp`;
  const send = (body, { session, method = "POST", headers = {}, auth = `Bearer ${token}` } = {}) => fetch(url, {
    method,
    headers: {
      accept: "application/json, text/event-stream", "content-type": "application/json",
      ...(auth ? { authorization: auth } : {}),
      ...(session ? { "mcp-session-id": session, "mcp-protocol-version": "2025-11-25" } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    signal: AbortSignal.timeout(3000),
  });
  const open = async () => {
    const response = await send(initialize);
    assert.equal(response.status, 200);
    const session = response.headers.get("mcp-session-id");
    assert.ok(session);
    await response.text();
    assert.equal((await send({ jsonrpc: "2.0", method: "notifications/initialized" }, { session })).status, 202);
    return session;
  };
  let id = 1;
  const rpc = async (session, method, params = {}) => {
    const response = await send({ jsonrpc: "2.0", id: ++id, method, params }, { session });
    assert.equal(response.status, 200);
    return message(await response.text());
  };
  const call = (session, name, args = {}) => rpc(session, "tools/call", { name, arguments: args });
  return { server, url, send, open, rpc, call, seen };
}

const message = text => JSON.parse(text.startsWith("{") ? text : text.split("\n").filter(line => line.startsWith("data:")).at(-1).slice(5));

const raw = (port, headers) => new Promise((resolve, reject) => {
  const req = nodeRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } },
  res => { res.resume(); resolve(res.statusCode); });
  req.on("error", reject);
  req.end(JSON.stringify(initialize));
});

test("a missing or wrong token is refused", async t => {
  const { send } = await start(t);
  for (const auth of [null, `Bearer ${"x".repeat(token.length)}`, "Bearer short", `Bearer ${token}x`, `Basic ${token}`, token]) {
    const response = await send(initialize, { auth });
    assert.equal(response.status, 401, String(auth));
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.equal(response.headers.get("mcp-session-id"), null);
  }
});

test("only allowed Host and loopback Origin values pass", async t => {
  const { server, send } = await start(t);
  assert.equal(await raw(server.port, { host: `attacker.example:${server.port}` }), 403);
  assert.equal(await raw(server.port, { host: "127.0.0.1:1" }), 403);
  assert.equal(await raw(server.port, { host: `localhost:${server.port}` }), 200);
  for (const origin of ["http://attacker.example", "null", "http://127.0.0.1.attacker.example", "file://localhost"]) {
    assert.equal((await send(initialize, { headers: { origin } })).status, 403, origin);
  }
  for (const origin of ["http://localhost:3000", "http://127.0.0.1", "https://[::1]:8443"]) {
    assert.equal((await send(initialize, { headers: { origin } })).status, 200, origin);
  }
});

test("configured allowed hosts replace the default", async t => {
  const { server } = await start(t, { allowedHosts: ["mcp.internal:1"] });
  assert.equal(await raw(server.port, { host: "mcp.internal:1" }), 200);
  assert.equal(await raw(server.port, { host: `127.0.0.1:${server.port}` }), 403);
});

test("a body over the limit is refused", async t => {
  const { send } = await start(t);
  assert.equal(MAX_BODY_BYTES, 1024 * 1024);
  assert.equal((await send(" ".repeat(MAX_BODY_BYTES + 1))).status, 413);
});

test("health needs no token and has no body; other paths and methods are refused", async t => {
  const { server, send } = await start(t);
  const health = await fetch(`http://127.0.0.1:${server.port}/health`);
  assert.equal(health.status, 200);
  assert.equal(await health.text(), "");
  assert.equal((await fetch(`http://127.0.0.1:${server.port}/other`)).status, 404);
  assert.equal((await send(undefined, { method: "PUT" })).status, 405);
});

test("requests without a known session are refused", async t => {
  const { send } = await start(t);
  assert.equal((await send({ jsonrpc: "2.0", id: 2, method: "tools/list" })).status, 400);
  assert.equal((await send("not json")).status, 400);
  assert.equal((await send({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { session: "unknown" })).status, 404);
  assert.equal((await send(undefined, { method: "GET" })).status, 400);
});

test("two sessions share the vault, and closing one keeps it open", async t => {
  const { send, open, rpc, call, seen } = await start(t);
  const [first, second] = [await open(), await open()];
  assert.notEqual(first, second);
  for (const session of [first, second]) {
    assert.equal((await rpc(session, "tools/list")).result.tools.length, 23);
    assert.match((await call(session, "get_balance")).result.content[0].text, /"balanceSat":7/);
  }
  const stream = await send(undefined, { session: first, method: "GET" });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type"), /text\/event-stream/);
  assert.equal((await send(undefined, { session: first, method: "DELETE" })).status, 200);
  await stream.text();
  assert.equal((await send({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { session: first })).status, 404);
  assert.ok(!(await call(second, "vault_status")).result.isError);
  assert.deepEqual(seen, ["status"]);
});

test("the number of open sessions is limited", async t => {
  const { send, open } = await start(t, { maxSessions: 2 });
  const results = await Promise.all([send(initialize), send(initialize), send(initialize)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 200, 503]);
  const session = results.find(r => r.status === 200).headers.get("mcp-session-id");
  assert.equal((await send(initialize)).status, 503);
  assert.equal((await send(undefined, { session, method: "DELETE" })).status, 200);
  await open();
});

test("a rejected initialization does not keep a session slot", async t => {
  const { send, open } = await start(t, { maxSessions: 1 });
  assert.equal((await send(initialize, { headers: { accept: "application/json" } })).status, 406);
  await open();
});

test("an idle session is closed, a session with a request in progress is not", async t => {
  const { send, open, call } = await start(t, { idleMs: 100 });
  const idle = await open();
  const busy = await open();
  const payment = call(busy, "pay_invoice", { invoice: "lntb1" });
  await delay(250);
  assert.equal((await send({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { session: idle })).status, 404);
  assert.ok(!(await payment).result.isError);
  assert.equal((await send({ jsonrpc: "2.0", id: 10, method: "tools/list" }, { session: busy })).status, 200);
});

test("requests of the 2026-07-28 revision are served without a session", async t => {
  const { send } = await start(t);
  const response = await send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  } } }, { headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" } });
  assert.equal(response.status, 200);
  assert.equal(message(await response.text()).result.tools.length, 23);
});

test("shutdown waits for a payment in progress and delivers its result", async t => {
  const { server, send, open, call, seen } = await start(t);
  const session = await open();
  const payment = call(session, "pay_invoice", { invoice: "lntb1" });
  await delay(50);
  const closed = server.close();
  const late = await send(initialize).then(r => r.status, () => "refused");
  assert.ok(late === 503 || late === "refused", String(late));
  assert.ok(!(await payment).result.isError);
  await closed;
  assert.deepEqual(seen, ["paid"]);
});

for (const [name, tool, options, min, max] of [
  ["other calls", "get_info", { drainMs: 100, paymentDrainMs: 5000 }, 100, 1500],
  ["a payment beyond its limit", "pay_invoice", { drainMs: 10, paymentDrainMs: 100 }, 100, 280],
]) {
  test(`shutdown gives up on ${name}`, async t => {
    const { server, open, call } = await start(t, options);
    const pending = call(await open(), tool, tool === "pay_invoice" ? { invoice: "lntb1" } : {}).catch(() => undefined);
    await delay(50);
    const started = Date.now();
    await server.close();
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= min - 60 && elapsed < max, String(elapsed));
    await pending;
  });
}

test("transport selection and HTTP settings come from the environment", () => {
  const read = () => `${token}\n`;
  assert.equal(httpOptions({}, read), undefined);
  assert.equal(httpOptions({ MCP_TRANSPORT: "stdio" }, read), undefined);
  assert.deepEqual(httpOptions({ MCP_TRANSPORT: "http" }, read), { token, host: "127.0.0.1", port: 8790 });
  assert.deepEqual(httpOptions({ MCP_TRANSPORT: "http", MCP_HTTP_HOST: "0.0.0.0", MCP_ALLOWED_HOSTS: " a:1, B:2 ," }, read),
    { token, host: "0.0.0.0", port: 8790, allowedHosts: ["a:1", "b:2"] });
  assert.throws(() => httpOptions({ MCP_TRANSPORT: "sse" }, read));
  assert.throws(() => httpOptions({ MCP_TRANSPORT: "http" }, () => " \n"));
  assert.throws(() => httpOptions({ MCP_TRANSPORT: "http" }, () => { throw new Error("ENOENT"); }));
});

test("startup fails without a token", async () => {
  await assert.rejects(startHttp({ createServer: () => ({}), token: "", host: "127.0.0.1", port: 0 }));
});
