// The tools of the executor over MCP: what each token sees, and that the old DCA is off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { parse } from "yaml";
import { httpOptions, startHttp } from "../dist/http.js";
import { createServer } from "../dist/server.js";
import { allowed } from "../dist/toolsets.js";
import { connect } from "./fixtures/mcp.mjs";
import { AMOUNT, world } from "./fixtures/executor.mjs";

const OWN = ["get_policy", "mandate_pause", "mandate_quote", "mandate_resume", "mandate_status", "mandate_swap", "mandate_sync"];

async function serve(t, scope, options) {
  const w = await world(t, options);
  const { guard, vault, phoenixd, executor } = w.p;
  const client = await connect(t, () => createServer(phoenixd, vault, guard, undefined, scope, executor));
  const tools = (await client.rpc("tools/list", {})).result.tools;
  const call = async (name, args) => {
    const answer = await client.call(name, args);
    return { ...answer, json: answer.error ? undefined : JSON.parse(answer.text) };
  };
  return { w, call, tools };
}

test("a strategy token sees its own mandate only, and no tool that names another", async t => {
  const { w, call, tools } = await serve(t, "strategy:dca");
  await w.mandate({ id: "m2" }, "other");
  assert.deepEqual(tools.map(tool => tool.name).sort(), OWN);
  for (const tool of tools) assert.equal(tool.inputSchema.properties?.mandate, undefined, tool.name);
  for (const name of ["prepare_swap", "commit", "pay_invoice", "get_receipts"]) assert.equal((await call(name, {})).error, true, name);
  assert.equal((await call("mandate_status", { mandate: "other" })).error, true);
  const status = (await call("mandate_status", {})).json;
  assert.equal(status.name, "dca");
  w.autoMine(w.p);
  const swap = (await call("mandate_swap", { requestId: "a:1", expectedRevision: status.revision, amountIn: AMOUNT })).json;
  assert.deepEqual([swap.status, swap.operation.state], ["operation", "bought"]);
  assert.doesNotMatch(JSON.stringify([swap, (await call("mandate_status", {})).json]), /accAbstOpK1|lnurl/i);
  assert.equal((await call("mandate_swap", { requestId: "bad id", expectedRevision: status.revision, amountIn: AMOUNT })).error, true);
});

test("a strategy token does not lift the pause after failures; full does", async t => {
  const own = await serve(t, "strategy:dca");
  const full = await connect(t, () => createServer(own.w.p.phoenixd, own.w.p.vault, own.w.p.guard, undefined, "full", own.w.p.executor));
  await own.w.p.executor.journal.change(state => { state.mandates.dca = { failures: 3, paused: { failures: 1 } }; });
  await own.call("mandate_resume", {});
  assert.deepEqual((await own.call("mandate_status", {})).json.paused, ["failures"]);
  assert.equal((await full.call("mandate_resume", {})).error, true, "full names the mandate");
  await full.call("mandate_resume", { mandate: "dca" });
  assert.deepEqual((await own.call("mandate_status", {})).json.paused, []);
});

test("the read token reads a named mandate and changes nothing", async t => {
  const { call, tools } = await serve(t, "read");
  const names = tools.map(tool => tool.name);
  assert.ok(names.includes("mandate_status") && names.includes("mandate_quote"));
  for (const name of ["mandate_swap", "mandate_sync", "mandate_pause", "mandate_resume"]) assert.ok(!names.includes(name), name);
  assert.equal((await call("mandate_status", { mandate: "dca" })).json.name, "dca");
  assert.equal((await call("mandate_status", { mandate: "../x" })).error, true);
});

test("the old DCA is off: no strategy tool, no old journal", async t => {
  const { w, tools, call } = await serve(t, "full");
  assert.deepEqual(tools.filter(tool => tool.name.startsWith("strategy_")), []);
  w.autoMine(w.p);
  const status = (await call("mandate_status", { mandate: "dca" })).json;
  await call("mandate_swap", { mandate: "dca", requestId: "r", expectedRevision: status.revision, amountIn: AMOUNT });
  await assert.rejects(access(`${w.state_dir}/dca.json`), { code: "ENOENT" });
  const index = await readFile(new URL("../dist/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(index, /strategy\//);
  await assert.rejects(access(new URL("../dist/strategy/resolve-cli.js", import.meta.url)), { code: "ENOENT" });
});

test("policy files name every mandate tool and no strategy tool", async () => {
  for (const file of ["../policygate.yaml", "../policygate.e2e.yaml"]) {
    const tools = parse(await readFile(new URL(file, import.meta.url), "utf8")).mcp.tools;
    assert.deepEqual(Object.keys(tools).filter(name => name.startsWith("strategy_")), [], file);
    for (const name of OWN) assert.equal(tools[name]?.kind, /status|quote|policy/.test(name) ? "read" : "write", `${file} ${name}`);
  }
});

test("a token of a mandate comes from its secret file", () => {
  const secrets = { mcp_strategy_dca: "dca-token\n", "mcp_strategy_limit-1": "limit-token", mcp_read_token: "read-token", mcp_tick_token: "tick" };
  const options = httpOptions({ MCP_TRANSPORT: "http" }, () => "full", name => secrets[name], () => Object.keys(secrets));
  assert.deepEqual([options.strategyTokens, options.readToken, options.tickToken], [{ dca: "dca-token", "limit-1": "limit-token" }, "read-token", undefined]);
  assert.throws(() => httpOptions({ MCP_TRANSPORT: "http" }, () => "full", () => "x", () => ["mcp_strategy_Bad_Name"]), /mandate name/);
  assert.equal(allowed("strategy:dca", "commit"), false);
});

test("over HTTP each token of a mandate opens its own mandate", async t => {
  const w = await world(t);
  await w.mandate({ id: "m2" }, "other");
  const { guard, vault, phoenixd, executor } = w.p;
  const server = await startHttp({ createServer: (activity, scope) => createServer(phoenixd, vault, guard, activity, scope, executor),
    token: "full-token", strategyTokens: { dca: "dca-token", other: "other-token" }, host: "127.0.0.1", port: 0, drainMs: 100 });
  t.after(() => server.close());
  const name = async token => {
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "mandate_status" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mandate_status", arguments: {},
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }) });
    const text = await response.text();
    return JSON.parse(JSON.parse(text.slice(text.indexOf("{"))).result.content[0].text).name;
  };
  assert.deepEqual([await name("dca-token"), await name("other-token")], ["dca", "other"]);
});
