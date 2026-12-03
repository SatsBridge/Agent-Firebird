import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRpcFilter, readUpstream } from "../dist/rpc-filter.js";

const hash = `0x${"ab".repeat(32)}`;
const receipt = extra => ({ type: "0x2", transactionHash: hash, cumulativeGasUsed: "0x5208", gasUsed: "0x5208", ...extra });

async function listen(t, server) {
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, options = {}) {
  const state = { requests: [], status: 200, body: "{}", headers: {}, hang: false, logs: [] };
  const upstream = await listen(t, createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    state.requests.push({ url: req.url, body });
    if (state.hang) return;
    res.writeHead(state.status, { "content-type": "application/json", ...state.headers });
    res.end(state.body);
  }));
  const url = await listen(t, createRpcFilter(`${upstream}/v3/private-api-key`, { log: line => state.logs.push(line), ...options }));
  const post = body => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
  return { state, url, upstream, post };
}

const reply = result => JSON.stringify({ jsonrpc: "2.0", id: 1, result });

test("removes a zero blobGasUsed from a single non-blob receipt", async t => {
  const { state, post } = await setup(t);
  state.body = reply(receipt({ blobGasUsed: "0x0" }));
  const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [hash] });
  const response = await post(request);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: receipt() });
  assert.deepEqual(state.requests, [{ url: "/v3/private-api-key", body: request }]);
});

test("removes it from every receipt of a block and of a batch reply", async t => {
  const { state, post } = await setup(t);
  state.body = `[${reply([receipt({ blobGasUsed: "0x0" }), receipt({ type: "0x0", blobGasUsed: "0x0" })])},${reply(receipt({ blobGasUsed: "0x0" }))}]`;
  const [block, single] = await (await post("[]")).json();
  assert.deepEqual(block.result, [receipt(), receipt({ type: "0x0" })]);
  assert.deepEqual(single.result, receipt());
});

test("forwards a reply it does not change byte for byte", async t => {
  const { state, post } = await setup(t);
  const bodies = [
    // A block header with no blob gas keeps its zero.
    `{"jsonrpc":"2.0","id":1,"result":{"number":"0x1","blobGasUsed":"0x0"}}`,
    // Blob receipts are never touched, whatever the value.
    reply([receipt({ type: "0x3", blobGasUsed: "0x20000" }), receipt({ type: "0x3", blobGasUsed: "0x0" })]),
    // A non-zero value on a non-blob receipt is not this defect: Helios must see it.
    reply(receipt({ blobGasUsed: "0x20000" })),
    `{ "id": 1, "result": 12345678901234567890123 }`,
    `not json with "blobGasUsed": "0x0"`,
  ];
  for (const body of bodies) {
    state.body = body;
    assert.equal(await (await post("{}")).text(), body);
  }
});

test("passes on the upstream status and retry-after", async t => {
  const { state, post } = await setup(t);
  state.status = 429;
  state.headers = { "retry-after": "7" };
  state.body = `{"jsonrpc":"2.0","id":1,"error":{"code":-32005,"message":"rate limited"}}`;
  const response = await post("{}");
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "7");
  assert.equal(await response.text(), state.body);
});

test("answers 502 without the upstream URL when the upstream does not reply", async t => {
  const { state, post } = await setup(t, { timeoutMs: 100 });
  state.hang = true;
  const response = await post("{}");
  assert.equal(response.status, 502);
  assert.equal(await response.text(), "upstream request failed\n");
  assert.deepEqual(state.logs, ["rpc-filter: upstream request failed (TimeoutError)"]);
});

test("does not follow an upstream redirect", async t => {
  const { state, post } = await setup(t);
  state.status = 307;
  state.headers = { location: "/elsewhere" };
  assert.equal((await post("{}")).status, 502);
  assert.equal(state.requests.length, 1);
});

test("refuses methods other than POST and oversized requests", async t => {
  const { state, url, post } = await setup(t, { maxRequestBytes: 16 });
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await post("x".repeat(17))).status, 413);
  assert.equal(state.requests.length, 0);
});

test("reads the upstream URL from a file and never echoes a bad value", async t => {
  const dir = await mkdtemp(`${tmpdir()}/firebird-rpc-`);
  t.after(() => rm(dir, { recursive: true }));
  const file = `${dir}/url`;
  await writeFile(file, "  https://rpc.invalid/key \n");
  assert.equal(await readUpstream(file), "https://rpc.invalid/key");
  for (const value of ["", "private-api-key", "ftp://private-api-key"]) {
    await writeFile(file, value);
    await assert.rejects(readUpstream(file), { message: "the execution RPC secret is not an http(s) URL" });
  }
  await assert.rejects(readUpstream(`${dir}/missing`), { message: "the execution RPC secret is not readable" });
});

test("the command fails with a fixed message when the secret is missing", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/rpc-filter.js", import.meta.url))], { env: { RPC_UPSTREAM_FILE: "/nonexistent" } });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const code = await new Promise(resolve => child.on("close", resolve));
  assert.equal(code, 1);
  assert.equal(stderr, "rpc-filter: the execution RPC secret is not readable\n");
});
