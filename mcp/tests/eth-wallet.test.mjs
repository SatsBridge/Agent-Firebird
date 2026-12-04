import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { keccak256, parseTransaction, recoverTransactionAddress, encodeFunctionResult, parseAbi, zeroAddress } from "viem";
import { runWallet } from "../dist/eth-wallet.js";
import { chainResult, chainState } from "./fixtures/chain.mjs";

const target = "0x1111111111111111111111111111111111111111";
const txHash = `0x${"ab".repeat(32)}`;
const blockHash = `0x${"cd".repeat(32)}`;
const abi = parseAbi(["function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)"]);
async function setup(t) {
  const dir = await mkdtemp(`${tmpdir()}/firebird-eth-`);
  const keyFile = `${dir}/key`;
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  await writeFile(keyFile, Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url").toString("hex"), { mode: 0o600 });
  const state = { chain: "0xaa36a7", requests: [], code: "0x6080", revert: false, failSend: false, emitted: [] };
  const block = { number: "0x100", hash: blockHash, parentHash: blockHash, timestamp: "0x123", baseFeePerGas: "0x3b9aca00", gasLimit: "0x1c9c380", gasUsed: "0x5208", transactions: [], nonce: "0x0000000000000000", miner: zeroAddress, difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", logsBloom: `0x${"00".repeat(256)}`, receiptsRoot: blockHash, sha3Uncles: blockHash, stateRoot: blockHash, transactionsRoot: blockHash, uncles: [], size: "0x100" };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    state.requests.push(rpc);
    let result;
    switch (rpc.method) {
      case "eth_chainId": result = state.chain; break;
      case "eth_getBalance": result = "0x10"; break;
      case "eth_getCode": result = state.code; break;
      case "eth_getTransactionCount": result = "0x0"; break;
      case "eth_getBlockByNumber": result = block; break;
      case "eth_maxPriorityFeePerGas": result = "0x3b9aca00"; break;
      case "eth_estimateGas": result = "0x5208"; break;
      case "eth_call": result = rpc.params[0].data.startsWith("0xa0e67e2b")
        ? encodeFunctionResult({ abi, functionName: "getOwners", result: [target, zeroAddress] })
        : encodeFunctionResult({ abi, functionName: "getThreshold", result: 2n }); break;
      case "eth_sendRawTransaction":
        assert.equal(state.emitted.length, 1, "transaction hash is printed before broadcast");
        if (state.failSend) { res.writeHead(500); res.end("private-provider-response"); return; }
        state.serialized = rpc.params[0];
        result = keccak256(rpc.params[0]); break;
      case "eth_getTransactionReceipt": result = {
        blockHash, blockNumber: "0xff", contractAddress: null, cumulativeGasUsed: "0x5208",
        effectiveGasPrice: "0x3b9aca00", from: zeroAddress, gasUsed: "0x5208", logs: [], logsBloom: `0x${"00".repeat(256)}`,
        status: state.revert ? "0x0" : "0x1", to: target, transactionHash: txHash, transactionIndex: "0x0", type: "0x2",
      }; break;
      default: throw new Error(`unexpected RPC ${rpc.method}`);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const rpcUrl = `http://127.0.0.1:${server.address().port}`;
  const run = args => runWallet(args, keyFile, rpcUrl, value => state.emitted.push(value));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true }); });
  return { state, run, keyFile };
}
test("Ethereum wallet reads its account and finalized balance without exposing the key", async t => {
  const { state, run } = await setup(t);
  const status = await run([]);
  assert.match(status.address, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(status.chainId, 11155111);
  assert.equal(status.balanceWei, "16");
  assert.equal(Object.keys(status).length, 3);
  assert.equal(state.requests.find(req => req.method === "eth_getBalance").params[1], "finalized");
});
test("Ethereum wallet inspects both undeployed and deployed vaults at finality", async t => {
  const { state, run } = await setup(t);
  const deployed = await run(["vault", target]);
  assert.equal(deployed.deployed, true);
  assert.equal(deployed.threshold, "2");
  assert.deepEqual(deployed.owners, [target, zeroAddress]);
  assert.ok(state.requests.filter(req => ["eth_getCode", "eth_call", "eth_getBalance"].includes(req.method)).every(req => req.params[1] === "finalized"));
  state.code = "0x";
  assert.equal((await run(["vault", target])).deployed, false);
});
test("Ethereum wallet signs a Sepolia transfer locally and prints its hash before broadcast", async t => {
  const { state, run } = await setup(t);
  const { address } = await run(["status"]);
  const sent = await run(["send", target, "1000"]);
  assert.equal(sent.status, "submitted");
  assert.equal(sent.transactionHash, keccak256(state.serialized));
  assert.equal(state.emitted[0].transactionHash, sent.transactionHash);
  const decoded = parseTransaction(state.serialized);
  assert.equal(decoded.chainId, 11155111);
  assert.equal(decoded.to.toLowerCase(), target);
  assert.equal(decoded.value, 1000n);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: state.serialized }), address);
});
test("Ethereum broadcast errors stay unknown and are never automatically resent", async t => {
  const { state, run } = await setup(t);
  state.failSend = true;
  await assert.rejects(run(["send", target, "1000"]), /outcome unknown/);
  assert.equal(state.requests.filter(req => req.method === "eth_sendRawTransaction").length, 1);
  assert.equal(state.emitted.length, 1);
});
test("Ethereum wallet verifies successful receipts and rejects reverts", async t => {
  const { state, run } = await setup(t);
  const result = await run(["receipt", txHash]);
  assert.equal(result.finalized, true);
  assert.equal(result.status, "success");
  state.revert = true;
  await assert.rejects(run(["receipt", txHash]), /reverted/);
});
test("Ethereum wallet refuses a mainnet RPC before reading its key or broadcasting", async t => {
  const { state, run } = await setup(t);
  state.chain = "0x1";
  await assert.rejects(run(["send", target, "1000"]), /Sepolia/);
  assert.equal(state.requests.length, 1);
});
test("Ethereum wallet rejects invalid arguments and keys", async t => {
  const { state, run, keyFile } = await setup(t);
  for (const args of [["anything"], ["status", "extra"], ["vault"], ["send", target], ["receipt", "x"],
    ["send", target, "0"], ["send", target, "-1"], ["send", target, "0.01"], ["send", target, (2n ** 256n).toString()]]) await assert.rejects(run(args));
  assert.equal(state.requests.length, 0);
  await writeFile(keyFile, "private-invalid-key");
  await assert.rejects(run([]), /Invalid Ethereum wallet key/);
  await writeFile(keyFile, "00".repeat(32));
  await assert.rejects(run([]), /Invalid Ethereum wallet key/);
});
test("safe-state checks a Safe through Helios without reading the key", async t => {
  const chain = chainState();
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: rpc.method === "eth_chainId" ? "0xaa36a7" : chainResult(chain, rpc) }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const run = () => runWallet(["safe-state", target], "/nonexistent", `http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(await run(), { address: target, block: "200", deployed: true, safeState: "ok", owners: chain.owners });
  chain.threshold = 1n;
  assert.equal((await run()).safeState, "mismatch: threshold");
  chain.code = "0x";
  assert.deepEqual(await run(), { address: target, block: "200", deployed: false, safeState: "ok", owners: [] });
  await assert.rejects(runWallet(["safe-state"], "/nonexistent", "http://127.0.0.1:1"), /Usage/);
});
