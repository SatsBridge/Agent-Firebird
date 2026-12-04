import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "../dist/server.js";
import { openGuard } from "./fixtures/policy.mjs";
import { VaultError } from "../dist/vault/lnurl.js";
import { calls } from "./fixtures/vault.mjs";

test("MCP discovers, validates and calls all six optional vault tools, and leaves the vault open when a session closes", async t => {
  const seen = [];
  const vault = Object.fromEntries(["status", "balance", "prepare", "commit", "receipts"].map(name => [name, async (...args) => { seen.push([name, args]); return { ok: true }; }]));
  vault.close = () => seen.push(["close"]);
  const [client, transport] = InMemoryTransport.createLinkedPair();
  let id = 0;
  const pending = new Map();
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
  const tools = (await rpc("tools/list", {})).result.tools;
  assert.equal(tools.length, 23);
  for (const { name, annotations } of tools.filter(tool => ["vault_status", "get_vault_balance", "prepare_batch", "prepare_swap", "commit", "get_receipts"].includes(tool.name))) {
    assert.equal(annotations.readOnlyHint, false, name);
    assert.equal(annotations.destructiveHint, name === "commit", name);
  }
  const commit = tools.find(tool => tool.name === "commit").description;
  assert.match(commit, /signed operation can still execute.*twice/);
  assert.match(commit, /final receipt.*refused.*get_receipts.*audit\.jsonl/);
  assert.doesNotMatch(commit, /Idempotent/);
  for (const [name, args] of [["vault_status", {}], ["get_vault_balance", {}], ["prepare_batch", { calls }],
    ["commit", { accAbstOpK1: "ab".repeat(32), waitMs: 0 }], ["get_receipts", {}]]) {
    assert.ok(!(await rpc("tools/call", { name, arguments: args })).result.isError);
  }
  assert.deepEqual(seen.map(call => call[0]), ["status", "balance", "prepare", "commit", "receipts"]);
  for (const [name, args] of [["prepare_batch", { calls: [] }], ["prepare_batch", { calls: [{ ...calls[0], operation: 1 }] }],
    ["commit", { accAbstOpK1: "invalid" }], ["get_vault_balance", { tokens: ["0x12"] }],
    ["get_vault_balance", { tokens: Array(11).fill(`0x${"11".repeat(20)}`) }], ["commit", { accAbstOpK1: "ab".repeat(32), waitMs: 60001 }]]) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert.ok(result.error || result.result?.isError);
  }
  const tokens = [`0x${"11".repeat(20)}`];
  assert.ok(!(await rpc("tools/call", { name: "get_vault_balance", arguments: { tokens } })).result.isError);
  assert.deepEqual(seen.at(-1), ["balance", [tokens]]);
  assert.match(tools.find(tool => tool.name === "get_vault_balance").description, /ERC-20.*fresh block.*never read from the contract/);
  assert.match(tools.find(tool => tool.name === "get_policy").description, /operator data, not checked against the chain/);
  vault.status = async () => { throw new VaultError("Configured Safe address mismatch."); };
  assert.match((await rpc("tools/call", { name: "vault_status", arguments: {} })).result.content[0].text, /Safe address mismatch/);
  await handle.close();
  assert.ok(!seen.some(call => call[0] === "close"));
});
