import { bech32 } from "bech32";
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer as createMcpServer } from "../dist/server.js";
import { PhoenixdClient } from "../dist/phoenixd/client.js";

const lnurl = bech32.encode("lnurl", bech32.toWords(Buffer.from(`https://example.com/login?tag=login&k1=${"ab".repeat(32)}`)), 4096);
const hash = "ab".repeat(32);
let backend, transport, handle, id = 0, calls = [], response = {}, status = 200;
const pending = new Map();

function rpc(method, params = {}) {
  const requestId = ++id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`RPC timeout ${method}`)); }, 5000);
    pending.set(requestId, (message) => { clearTimeout(timer); resolve(message); });
    transport.send({ jsonrpc: "2.0", id: requestId, method, params }).catch(reject);
  });
}
const call = (name, args = {}) => rpc("tools/call", { name, arguments: args });
before(async () => {
  backend = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, method: req.method, body, authorization: req.headers.authorization });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve, reject) => {
    backend.once("error", reject);
    backend.listen(0, "127.0.0.1", resolve);
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  transport = clientTransport;
  transport.onmessage = message => {
    const resolve = pending.get(message.id);
    if (resolve) { pending.delete(message.id); resolve(message); }
  };
  await transport.start();
  handle = serveStdio(() => createMcpServer(new PhoenixdClient(
    `http://127.0.0.1:${backend.address().port}`, "test-password",
  )), { transport: serverTransport });
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
  });
  assert.equal(initialized.result.serverInfo.name, "firebird-phoenixd");
  await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
});
after(async () => {
  await handle?.close();
  await new Promise(resolve => backend?.close(resolve));
});

const cases = [
  ["get_info", {}, "/getinfo", { nodeId: "node", channels: [], chain: "testnet", blockHeight: null, version: "0.9.3" }],
  ["get_balance", {}, "/getbalance", { balanceSat: 0, feeCreditSat: 0 }],
  ["get_offer", {}, "/getoffer", "lno1offer"],
  ["get_ln_address", {}, "/getlnaddress", "node@example.com"],
  ["get_swap_in_address", {}, "/getswapinaddress", { address: "tb1address", index: 0 }],
  ["estimate_liquidity_fees", { amountSat: 100 }, "/estimateliquidityfees?amountSat=100", { miningFeeSat: 1, serviceFeeSat: 2 }],
  ["decode_invoice", { invoice: "lntb1" }, "/decodeinvoice", { chain: "testnet", amount: 1000, paymentHash: hash }],
  ["create_invoice", { description: "test" }, "/createinvoice", { serialized: "lntb1", paymentHash: hash }],
  ["pay_invoice", { invoice: "lntb1" }, "/payinvoice", {
    recipientAmountSat: 10, routingFeeSat: 1, paymentId: "id", paymentHash: hash, paymentPreimage: "hidden-preimage",
  }],
  ["get_outgoing_by_hash", { paymentHash: hash }, `/payments/outgoingbyhash/${hash}`, {
    type: "outgoing_payment", isPaid: false, sent: 0, fees: 0,
  }],
  ["list_outgoing", {}, "/payments/outgoing?all=false&limit=20", []],
  ["lnurl_auth", { lnurl }, "/lnurlauth", "ok"],
];

test("tools/list exposes the twelve intended wallet tools", async () => {
  const { result } = await rpc("tools/list");
  assert.deepEqual(result.tools.map(t => t.name).sort(), cases.map(c => c[0]).sort());
  assert.equal(result.tools.find(t => t.name === "pay_invoice").annotations.destructiveHint, true);
});
for (const [name, args, path, body] of cases) {
  test(`MCP ${name} reaches the authenticated Phoenixd endpoint`, async () => {
    response = body; status = 200; calls = [];
    const { result } = await call(name, args);
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, path);
    assert.equal(calls[0].method, ["decode_invoice", "create_invoice", "pay_invoice", "lnurl_auth"].includes(name) ? "POST" : "GET");
    assert.match(calls[0].authorization, /^Basic /);
    assert.ok(!JSON.stringify(result).includes("hidden-preimage"));
  });
}
for (const [name, args] of [
  ["pay_invoice", { invoice: "x", amountSat: -1 }],
  ["pay_invoice", { invoice: "x", amountSat: 0.1 }],
  ["get_outgoing_by_hash", { paymentHash: "../getbalance" }],
  ["list_outgoing", { limit: 101 }],
  ["get_info", { url: "http://attacker/" }],
  ["create_invoice", { description: "x", amountSat: Number.MAX_SAFE_INTEGER + 1 }],
  ["pay_invoice", { invoice: "x".repeat(16385) }],
]) {
  test(`MCP rejects invalid ${name} input ${JSON.stringify(args).slice(0, 90)}`, async () => {
    calls = [];
    const message = await call(name, args);
    assert.ok(message.error || message.result?.isError);
    assert.equal(calls.length, 0);
  });
}
test("errors hide upstream data and preserve uncertain payment outcomes", async () => {
  response = { password: "private-body" }; status = 500;
  const ordinary = await call("get_balance");
  assert.equal(ordinary.result.isError, true);
  assert.ok(!JSON.stringify(ordinary).includes("private-body"));
  const unknown = await call("pay_invoice", { invoice: "lntb1" });
  assert.match(unknown.result.content[0].text, /outcome unknown/);
  status = 200; response = { reason: "private-body" };
  const failed = await call("pay_invoice", { invoice: "lntb1" });
  assert.match(failed.result.content[0].text, /reported a payment failure/);
  assert.ok(!JSON.stringify(failed).includes("private-body"));
});
