import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "../dist/server.js";
import { openGuard } from "./fixtures/policy.mjs";

const FILES = ["policygate.yaml", "policygate.e2e.yaml"];

async function serverTools(t, vault) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map();
  let id = 0;
  client.onmessage = message => pending.get(message.id)?.(message);
  await client.start();
  const handle = serveStdio(() => createServer({}, vault, openGuard), { transport });
  t.after(() => handle.close());
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    pending.set(requestId, resolve);
    client.send({ jsonrpc: "2.0", id: requestId, method, params }).catch(reject);
  });
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return (await rpc("tools/list", {})).result.tools;
}

const read = name => readFile(new URL(`../${name}`, import.meta.url), "utf8");

/** The tool table as written: one `name: {kind: ...}` line per tool. */
function toolTable(yaml) {
  const section = yaml.split(/^ {2}tools:\n/m)[1];
  assert.ok(section, "no mcp.tools section");
  const table = new Map();
  for (const line of section.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const entry = /^ {4}([a-z_]+): \{kind: (read|write|spend)\b[^}]*\}$/.exec(line);
    assert.ok(entry, `unexpected line in mcp.tools: ${line}`);
    assert.ok(!table.has(entry[1]), `duplicate tool ${entry[1]}`);
    table.set(entry[1], entry[2]);
  }
  return table;
}

for (const file of FILES) {
  test(`${file} lists exactly the server tools, with matching kinds`, async t => {
    const table = toolTable(await read(file));
    const tools = await serverTools(t, {});
    assert.deepEqual([...table.keys()].sort(), tools.map(tool => tool.name).sort());
    for (const { name, annotations } of tools) {
      assert.equal(table.get(name) === "read", annotations.readOnlyHint, name);
      // A swap by mandate spends only through its own commit, which is judged as a spend.
      assert.equal(table.get(name) === "spend" || name === "mandate_swap", annotations.destructiveHint, name);
    }
  });
}

test("the mandate tools that change something are enforced in both policy files", async () => {
  for (const file of FILES) {
    const yaml = await read(file);
    for (const name of ["mandate_swap", "mandate_sync", "mandate_pause", "mandate_resume"]) {
      assert.match(yaml, new RegExp(`^    ${name}: \\{kind: write, mode: enforce\\}$`, "m"), `${file} ${name}`);
    }
    for (const name of ["mandate_status", "mandate_quote"]) assert.match(yaml, new RegExp(`^    ${name}: \\{kind: read\\}$`, "m"));
  }
});

test("the server registers the same tools without a vault", async t => {
  const names = async vault => (await serverTools(t, vault)).map(tool => tool.name).sort();
  assert.deepEqual(await names(), await names({}));
});

test("the live test policy differs from the default only in its budgets, the USDC asset and the swaps", async () => {
  const [base, e2e] = await Promise.all(FILES.map(read));
  const body = yaml => yaml.replace(/^ *#.*\n/gm, "");
  const live = body(e2e)
    .replace(/^ {6}"0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238": .*\n/m, "")
    .replace(/^ {4}swaps:\n(?: {6}.*\n)+/m, "");
  assert.equal(live, body(base)
    .replace("session_budget_sat: 1000", "session_budget_sat: 600")
    .replace("daily_budget_sat: 1000", "daily_budget_sat: 2000"));
});
