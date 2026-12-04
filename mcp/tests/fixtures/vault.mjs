import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { bech32 } from "bech32";
import { zeroAddress } from "viem";
import { encodeFunctionData, parseAbi } from "viem";
import { callDataVariants, initializer, operationHashes, PINNED, prepareSchema, validateSafe } from "../../dist/vault/security.js";
import { chainResult, chainState, quoteAnswer } from "./chain.mjs";

export const rawSafe = JSON.parse(await readFile(new URL("./safe.json", import.meta.url)));
export const ownerKey = "0258ad0eae4799a59af61fbaa3cb42653607a4606be1e7fcd00a4ea112ed665863"; // gitleaks:allow -- recorded public linking key
export const ownerAddress = "0x85105A436bc594D9cc87dc6A730593bfDBdDd549";
export const safeAddress = "0xD77Ae6d44C6f3808D8253cfCA836efBF12743689";
export const paymentHash = "ab".repeat(32);
export const sessionK1 = "cd".repeat(32);
/** The factory fields of an operation that deploys the Safe. */
export const factory = (() => {
  const safe = validateSafe(rawSafe, ownerKey, ownerAddress, safeAddress);
  return { factory: PINNED.safeProxyFactoryAddress, factoryData: encodeFunctionData({
    abi: parseAbi(["function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce)"]),
    functionName: "createProxyWithNonce", args: [PINNED.safeSingletonAddress, initializer(safe), safe.saltNonce] }) };
})();
export const encodeLnurl = raw => bech32.encode("lnurl", bech32.toWords(Buffer.from(raw)), 4096);
export function feeInvoice(timestamp = Math.floor(Date.now() / 1000), expiry = 300, serial = 0) {
  const toWords = (number, count) => Array.from({ length: count }, (_, i) => Math.floor(number / 32 ** (count - i - 1)) % 32);
  return bech32.encode("lntb100n", [...toWords(timestamp, 7), 6, 0, 2, ...toWords(expiry, 2), ...Array(102).fill(0), ...toWords(serial, 2)], 16384);
}
export const loginLnurl = (base, extras = "&_ext_sb_prepare=no&_ext_sb_type=userOp") => encodeLnurl(`${base}/login?tag=login&k1=${sessionK1}&action=register${extras}`);
export const calls = [{ to: zeroAddress, value: "0", data: "0x" }];
export const json = (res, value, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
export function prepared(base, calls, patch = {}) {
  const parsed = prepareSchema.parse({
    userOp: { sender: safeAddress, nonce: "1", callData: callDataVariants(calls)[0], signature: `0x${"00".repeat(12)}`,
      callGasLimit: "150000", verificationGasLimit: "500000", preVerificationGas: "50000",
      maxFeePerGas: "1500000000", maxPriorityFeePerGas: "1000000",
      paymaster: "0x0000000000000000000000000000000000000abc", paymasterData: "0x",
      paymasterVerificationGasLimit: "10000", paymasterPostOpGasLimit: "1", ...patch },
    userOpHash: `0x${"00".repeat(32)}`, accAbstOpK1: "00".repeat(32),
    feeInvoiceLn: feeInvoice(), serviceFeeMsat: 1000, signAccAbstOpK1Lnurl: "", authToken: "private-token",
  });
  const hashes = operationHashes(parsed.userOp, rawSafe);
  return JSON.parse(JSON.stringify({ ...parsed, accAbstOpK1: hashes.k1.slice(2), userOpHash: hashes.userOpHash,
    signAccAbstOpK1Lnurl: encodeLnurl(`${base}/commit?tag=login&k1=${hashes.k1.slice(2)}&action=auth`) },
    (_k, value) => typeof value === "bigint" ? value.toString() : value));
}
export function receipt(hash, success = true) {
  return { receiptType: "userOp", receipt: { userOpHash: hash, success, actualGasCost: "443475000n", actualGasUsed: "443475n",
    receipt: { transactionHash: `0x${"ef".repeat(32)}`, blockNumber: "123n" } } };
}
export async function backend() {
  const streams = new Set();
  const state = { requests: [], instances: [], signs: 0, payments: 0, receiptRows: [], paymentStatus: { status: "none" },
    loginPatch: {}, ownerPatch: {}, initPatch: {}, preparePatch: {}, responseStatus: 200, invoicePatch: {},
    responseBody: undefined, signError: undefined, payError: undefined, payMismatch: false, chainId: "0xaa36a7", chain: chainState() };
  let base;
  const invoices = new Map();
  const send = event => { for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\r\n\r\n`); };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    state.requests.push({ url: req.url, body, method: req.method, authorization: req.headers.authorization });
    const stream = /^\/api\/v1\/vault\/([a-z]+)\?/.exec(req.url);
    if (stream) {
      state.instances.push(stream[1]);
      res.writeHead(state.streamStatus ?? 200, { "content-type": "text/event-stream" });
      if (state.streamStatus && state.streamStatus !== 200) { res.end(); return; }
      streams.add(res);
      res.on("close", () => streams.delete(res));
      res.write(`: heartbeat\n\ndata: {invalid}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "init", sessionK1, chainId: 11155111,
        signSessionK1Lnurl: loginLnurl(base, state.loginExtras), ...state.initPatch })}\n\n`);
    } else if (req.url === "/prepare") {
      const calls = JSON.parse(new URLSearchParams(body).get("calls"));
      const feeInvoiceLn = feeInvoice(undefined, undefined, invoices.size);
      state.lastPrepared = { ...prepared(base, calls, state.operationPatch), feeInvoiceLn };
      invoices.set(feeInvoiceLn, state.lastPrepared.userOpHash);
      json(res, state.responseBody ?? { ...state.lastPrepared, ...state.preparePatch }, state.responseStatus);
    } else if (req.url.startsWith("/receipts")) {
      if (state.receiptRedirect) { res.writeHead(302, { location: `${base}/stolen` }); res.end(); }
      else json(res, { receiptsWithEventLog: state.receiptRows, authToken: "refreshed-private-token" });
    } else if (req.url === "/rpc") {
      const rpc = JSON.parse(body);
      if (state.chain.down || state.chain.fail.has(rpc.method)) return json(res, { error: "private-rpc-data" }, 500);
      if (state.chain.hang.has(rpc.method) || (rpc.method === "eth_call" && state.chain.hangTokens.has(rpc.params[0].to.toLowerCase()))) return;
      const quote = quoteAnswer(state.chain, rpc);
      if (quote === "transport") return json(res, { error: "private-rpc-data" }, 500);
      if (quote) return json(res, { jsonrpc: "2.0", id: rpc.id, ...quote });
      const result = rpc.method === "eth_chainId" ? state.chainId : chainResult(state.chain, rpc);
      json(res, { jsonrpc: "2.0", id: rpc.id, result });
    } else json(res, { error: "private-server-data" }, 500);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const phoenixd = {
    async lnurlAuth(lnurl) {
      if (state.signError) throw state.signError;
      state.signs++;
      if (lnurl === loginLnurl(base, state.loginExtras)) {
        send({ type: "prepareLogin", sessionK1, counterpartyKey: ownerKey, counterpartyAddress: ownerAddress, ...state.ownerPatch });
        send({ type: "logined", accAbstType: "safe", accAbstAddress: safeAddress, accAbstParams: rawSafe,
          accAbstDeployed: false, prepareUserOpUrl: `${base}/prepare`, receiptsUrl: `${base}/receipts`,
          authToken: "private-token", ...state.loginPatch });
      }
    },
    async getInfo() { return { chain: "testnet3" }; },
    async decodeInvoice(invoice) { return { chain: "testnet3", paymentHash, amount: 10000,
      description: `service fee for ${invoices.get(invoice) ?? state.lastPrepared.userOpHash}`, expirySeconds: 300, ...state.invoicePatch }; },
    async getOutgoingByHash() { if (state.lookupError) throw new Error("private-error"); return state.paymentStatus; },
    async payInvoice() {
      state.payments++;
      if (state.payError) throw state.payError;
      state.paymentStatus = { status: "succeeded", sentSat: 11, routingFeeSat: 1 };
      return { paymentHash: state.payMismatch ? "wrong" : paymentHash, recipientAmountSat: 10, routingFeeSat: 1, paymentPreimage: "hidden" };
    },
  };
  return { base, state, phoenixd, send, close: async () => {
    for (const stream of streams) stream.end();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  } };
}
