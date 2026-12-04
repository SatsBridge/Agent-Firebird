// The real policygate behind the real server. Needs a binary: POLICYGATE_BIN, the
// one in the image, or Go with the fork sources in POLICYGATE_SRC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "../dist/server.js";
import { createGuard } from "../dist/policy/guard.js";
import { PagEngine } from "../dist/policy/engine.js";
import { HASH, fakePhoenixd, policyDir } from "./fixtures/policy.mjs";

function findBinary() {
  for (const path of [process.env.POLICYGATE_BIN, "/usr/local/bin/policygate"]) if (path && existsSync(path)) return path;
  if (!process.env.POLICYGATE_SRC) return undefined;
  try {
    const out = `${mkdtempSync(`${tmpdir()}/policygate-`)}/policygate`;
    execFileSync("go", ["build", "-o", out, "./cmd/policygate"], { cwd: process.env.POLICYGATE_SRC, stdio: "inherit" });
    return out;
  } catch { return undefined; }
}
const binary = findBinary();
const skip = binary ? false : "no policygate binary: set POLICYGATE_BIN, or install Go and set POLICYGATE_SRC";

async function start(t, mode = "enforce") {
  const paths = await policyDir(t);
  const policy = await readFile(new URL("../policygate.yaml", import.meta.url), "utf8");
  await writeFile(paths.config, policy.replace(/^mode: enforce/m, `mode: ${mode}`).replace("/data/policy/audit.jsonl", `${paths.state}/audit.jsonl`));
  const phoenixd = fakePhoenixd();
  const forbidden = [];
  for (const name of ["createInvoice", "createOffer", "lnurlAuth"]) phoenixd[name] = async () => { forbidden.push(name); return {}; };
  const guard = await createGuard({ engine: new PagEngine({ binary, config: paths.config }), phoenixd, config: paths.config, stateDir: paths.state });
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map();
  let id = 0;
  client.onmessage = message => pending.get(message.id)?.(message);
  await client.start();
  const handle = serveStdio(() => createServer(phoenixd, undefined, guard), { transport });
  t.after(async () => { await handle.close(); guard.close(); });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    pending.set(requestId, resolve);
    client.send({ jsonrpc: "2.0", id: requestId, method, params }).catch(reject);
  });
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const call = async (name, args = {}) => {
    const { result } = await rpc("tools/call", { name, arguments: args });
    return { error: result.isError === true, text: result.content[0].text };
  };
  const records = async () => (await readFile(`${paths.state}/audit.jsonl`, "utf8")).trim().split("\n").map(JSON.parse);
  return { ...paths, phoenixd, forbidden, call, records };
}

test("enforce: pays within the limits, denies above, and keeps the audit private", { skip }, async t => {
  const { phoenixd, call, records, state } = await start(t);
  const paid = await call("pay_invoice", { invoice: "lntb1qqq" });
  assert.equal(paid.error, false, paid.text);
  phoenixd.state.hash = "ef".repeat(32);
  phoenixd.state.amountMsat = 101_000;
  const denied = await call("pay_invoice", { invoice: "lntb1qqq" });
  assert.equal(denied.error, true);
  assert.deepEqual(Object.keys(JSON.parse(denied.text)), ["code", "matched_by", "reason"]);
  assert.equal(JSON.parse(denied.text).code, "max_payment");
  assert.equal(phoenixd.state.pays.length, 1);
  const policy = JSON.parse((await call("get_policy")).text);
  assert.deepEqual(policy.remaining, { session_sat: 289, daily_sat: 989 });
  assert.deepEqual((await records()).map(r => [r.record, r.decision || r.status || ""]),
    [["decision", "allow"], ["intent", ""], ["outcome", "succeeded"], ["decision", "deny"]]);
  assert.equal((await stat(`${state}/audit.jsonl`)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(`${state}/audit.jsonl`, "utf8"), /lntb1qqq/);
});

test("enforce: an unknown outcome blocks a second payment of the hash", { skip }, async t => {
  const { phoenixd, call } = await start(t);
  phoenixd.state.outcome = "unknown";
  assert.match((await call("pay_invoice", { invoice: "lntb1qqq" })).text, /Outcome unknown/);
  assert.equal(JSON.parse((await call("pay_invoice", { invoice: "lntb1qqq" })).text).code, "duplicate_hash");
  assert.equal(phoenixd.state.pays.length, 1);
});

test("paper: nothing signs, pays or creates an invoice", { skip }, async t => {
  const { phoenixd, forbidden, call, records } = await start(t, "paper");
  const paid = await call("pay_invoice", { invoice: "lntb1qqq" });
  assert.equal(paid.error, false, paid.text);
  assert.equal(paid.text.split("\n")[0], "paper: no funds moved");
  for (const [name, args] of [["create_invoice", { description: "d", amountSat: 5 }], ["create_offer", {}], ["vault_status", {}]]) {
    const result = await call(name, args);
    assert.equal(result.error, false, `${name}: ${result.text}`);
    assert.equal(JSON.parse(result.text).paper, true);
  }
  assert.deepEqual(forbidden, []);
  assert.equal(phoenixd.state.pays.length, 0);
  assert.equal((await records()).filter(r => r.record === "outcome" && r.status === "paper").length, 4);
});

test("a policy that cannot be used still lets read tools run", { skip }, async t => {
  const { config, call, phoenixd } = await start(t);
  const policy = await readFile(config, "utf8");
  await writeFile(config, policy.replace("daily_budget_sat: 1000", "daily_budget_sat: nonsense"));
  assert.equal((await call("get_info")).error, false);
  assert.equal(JSON.parse((await call("pay_invoice", { invoice: "lntb1qqq" })).text).code, "policy_error");
  assert.equal(phoenixd.state.pays.length, 0);
});
