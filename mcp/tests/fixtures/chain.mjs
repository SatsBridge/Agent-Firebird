// A fake Helios: JSON-RPC answers for the Safe and receipt checks.
import { readFile } from "node:fs/promises";
import { decodeAbiParameters, encodeAbiParameters, encodeFunctionResult, pad, parseAbi, toEventSelector, toFunctionSelector, zeroAddress, zeroHash } from "viem";
import { PROXY_CODE } from "../../dist/vault/constants.js";
import { PINNED } from "../../dist/vault/security.js";

const rawSafe = JSON.parse(await readFile(new URL("./safe.json", import.meta.url)));
export const RUNTIME = `0x${PROXY_CODE.slice(2 + 0x119 * 2, 2 + (0x119 + 0xab) * 2)}`;
export const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
export const HANDLER_SLOT = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5";
export const SENTINEL = "0x0000000000000000000000000000000000000001";
export const EVENT_TOPIC = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
const abi = parseAbi([
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[], address)",
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);
export const QUOTER = "0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3";
const QUOTE_INPUT = ["address", "address", "uint256", "uint24", "uint160"].map(type => ({ type }));
const blockHash = `0x${"cd".repeat(32)}`;
const quantity = value => `0x${BigInt(value).toString(16)}`;

export function chainState() {
  return { version: "helios-0.12.1", age: 0, head: 200, finalized: 150, down: false, hang: new Set(), fail: new Set(), code: RUNTIME,
    singleton: PINNED.safeSingletonAddress, owners: rawSafe.owners.map(owner => owner.address), threshold: 2n,
    modules: [PINNED.safe4337ModuleAddress], next: SENTINEL, guard: zeroHash, handler: PINNED.safe4337ModuleAddress,
    receipts: new Map(), quotes: new Map(), balance: 10n ** 18n, tokens: new Map(), decimals: new Map(), hangTokens: new Set() };
}
export function eventLog({ userOpHash, sender, success = true, cost = 443475000n, used = 443475n, address = PINNED.entryPoint, block = 123 }) {
  return { block, logs: [{ address, topics: [EVENT_TOPIC, userOpHash, pad(sender), pad(zeroAddress)],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [1n, success, cost, used]) }] };
}
export const transferLog = (token, from, to, value) => ({ address: token,
  topics: [toEventSelector("Transfer(address,address,uint256)"), pad(from), pad(to)], data: encodeAbiParameters([{ type: "uint256" }], [value]) });
export const deployedLog = (userOpHash, sender) => ({ address: PINNED.entryPoint,
  topics: [toEventSelector("AccountDeployed(bytes32,address,address,address)"), userOpHash, pad(sender)],
  data: encodeAbiParameters([{ type: "address" }, { type: "address" }], [zeroAddress, zeroAddress]) });
export const beforeExecutionLog = () => ({ address: PINNED.entryPoint, topics: [toEventSelector("BeforeExecution()")], data: "0x" });
function block(number, age) {
  return { number: quantity(number), hash: blockHash, parentHash: blockHash, timestamp: quantity(Math.floor(Date.now() / 1000) - age),
    baseFeePerGas: "0x1", gasLimit: "0x1c9c380", gasUsed: "0x0", transactions: [], nonce: "0x0000000000000000", miner: zeroAddress,
    difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", logsBloom: `0x${"00".repeat(256)}`, receiptsRoot: blockHash,
    sha3Uncles: blockHash, stateRoot: blockHash, transactionsRoot: blockHash, uncles: [], size: "0x100" };
}
/** QuoterV2: a fee tier without an entry reverts, "transport" fails the request. */
export function quoteAnswer(chain, { method, params }) {
  if (method !== "eth_call" || params[0].to.toLowerCase() !== QUOTER.toLowerCase()) return undefined;
  const [, , , fee] = decodeAbiParameters(QUOTE_INPUT, `0x${params[0].data.slice(10)}`);
  const quote = chain.quotes.get(Number(fee));
  if (quote === "transport") return "transport";
  if (quote === undefined) return { error: { code: 3, message: "execution reverted" } };
  return { result: encodeAbiParameters(["uint256", "uint160", "uint32", "uint256"].map(type => ({ type })), [quote, 0n, 0, 0n]) };
}
export function chainResult(chain, { method, params }) {
  switch (method) {
    case "web3_clientVersion": return chain.version;
    case "eth_getBlockByNumber": return params[0] === "finalized" ? block(chain.finalized, 900) : block(chain.head, chain.age);
    case "eth_getCode": return chain.code;
    case "eth_getStorageAt": {
      const slot = BigInt(params[1]);
      if (slot === 0n) return pad(chain.singleton);
      if (slot === BigInt(GUARD_SLOT)) return pad(chain.guard);
      if (slot === BigInt(HANDLER_SLOT)) return pad(chain.handler);
      throw new Error("unexpected slot");
    }
    case "eth_getBalance": return params[1] === "finalized" ? "0x123" : quantity(chain.balance);
    case "eth_call": {
      const selector = params[0].data.slice(0, 10);
      if (selector === toFunctionSelector("decimals()")) {
        const places = chain.decimals.get(params[0].to.toLowerCase());
        return places === undefined ? "0x" : encodeAbiParameters([{ type: "uint256" }], [BigInt(places)]);
      }
      if (selector === toFunctionSelector("balanceOf(address)")) {
        const held = chain.tokens.get(params[0].to.toLowerCase());
        return held === undefined ? "0x" : encodeFunctionResult({ abi, functionName: "balanceOf", result: held });
      }
      const [functionName, result] = selector === toFunctionSelector("getOwners()") ? ["getOwners", chain.owners]
        : selector === toFunctionSelector("getThreshold()") ? ["getThreshold", chain.threshold]
        : ["getModulesPaginated", [chain.modules, chain.next]];
      return encodeFunctionResult({ abi, functionName, result });
    }
    case "eth_getTransactionReceipt": {
      const found = chain.receipts.get(params[0]);
      if (!found) return null;
      const common = { blockHash, blockNumber: quantity(found.block), transactionHash: params[0], transactionIndex: "0x0" };
      return { ...common, contractAddress: null, cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", from: zeroAddress, to: zeroAddress,
        gasUsed: "0x1", logsBloom: `0x${"00".repeat(256)}`, status: "0x1", type: "0x2",
        logs: found.logs.map((log, index) => ({ ...common, ...log, logIndex: quantity(index), removed: false })) };
    }
    default: return undefined;
  }
}
