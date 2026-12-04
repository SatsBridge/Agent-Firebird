import {
  createPublicClient, decodeAbiParameters, erc20Abi, getAddress, http, keccak256, pad, parseAbi, toEventSelector, TransactionReceiptNotFoundError, zeroHash,
  type Address, type Hex, type Log,
} from "viem";
import { sepolia } from "viem/chains";
import { FALLBACK_HANDLER_SLOT, GUARD_SLOT, MODULE_SENTINEL, PROXY_RUNTIME_HASH, USER_OPERATION_EVENT } from "./constants.js";
import { VaultError } from "./lnurl.js";
import { PINNED, same } from "./security.js";

const abi = parseAbi([
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[], address)",
]);
const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const ACCOUNT_DEPLOYED = toEventSelector("AccountDeployed(bytes32,address,address,address)");
const BEFORE_EXECUTION = toEventSelector("BeforeExecution()");
// Sepolia logs a native transfer as one of this address, which holds no contract.
const SYSTEM_ADDRESS = "0xfffffffffffffffffffffffffffffffffffffffe";
const MAX_HEAD_AGE_S = 300;
// Helios serves receipts only for this many blocks.
const RECEIPT_WINDOW = 8191n;
const MAX_VERIFIED = 20;

export type SafeCheck = { block: bigint; deployed: boolean; owners: readonly Address[]; mismatch?: string };
export type ChainBalances = { block: string; balances: Record<string, string> };
export type Holding = { balance?: bigint | undefined; decimals?: number | undefined };
export type Holdings = { block: string; time: number; native: bigint; tokens: Holding[] };
export type ReportedReceipt = {
  userOpHash: string; success: boolean; actualGasUsed: string; actualGasCostWei: string; transactionHash: string; blockNumber: string;
};
export type Transfer = { token: string; direction: "in" | "out" | "self"; amount: string; counterparty: string };
export type Effect = { kind: "call" | "deploy" | "failed" | "transfer"; deployed: boolean; transfers: Transfer[] };
export type Verification = { verified: boolean | "pending" | "out_of_window"; finalized?: boolean; mismatch?: string; reason?: string; effect?: Effect };

const unavailable = () => new VaultError("The chain could not be read through Helios (evm_state_unavailable).");
const reasonOf = (error: unknown) => (error instanceof VaultError ? error : unavailable()).message;
class TimedOut extends Error {}
export type Client = ReturnType<ChainVerifier["client"]>;

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new TimedOut()), Math.max(ms, 0)); });
  try { return await Promise.race([work, limit]); } finally { clearTimeout(timer); }
}

/** The transfer logs of one operation, from the Safe's side. Absent when its logs cannot be told apart. */
export function effectOf(logs: readonly Log[], own: Log, safe: string, userOpHash: string, success: boolean): Effect | undefined {
  const entry = (log: Log) => same(log.address, PINNED.entryPoint);
  const deployed = logs.some(log => entry(log) && log.topics[0] === ACCOUNT_DEPLOYED && same(log.topics[1] ?? "", userOpHash));
  if (!success) return { kind: "failed", deployed, transfers: [] };
  // A bundle holds many operations: ours ran after the previous boundary of the EntryPoint.
  const end = logs.indexOf(own);
  const start = logs.slice(0, end).findLastIndex(log => entry(log) && (log.topics[0] === USER_OPERATION_EVENT || log.topics[0] === BEFORE_EXECUTION));
  if (start < 0) return undefined;
  const transfers = logs.slice(start + 1, end).flatMap(({ address, topics, data }): Transfer[] => {
    // Three topics and one word is ERC-20; an indexed id is something else.
    if (topics[0] !== TRANSFER || topics.length !== 3 || data.length !== 66 || BigInt(data) === 0n) return [];
    const [from, to] = [topics[1]!, topics[2]!].map(topic => getAddress(`0x${topic.slice(26)}`)) as [Address, Address];
    const out = same(from, safe);
    const back = same(to, safe);
    if (!out && !back) return [];
    return [{ token: same(address, SYSTEM_ADDRESS) ? "native" : address, direction: out && back ? "self" : out ? "out" : "in",
      amount: String(BigInt(data)), counterparty: out ? to : from }];
  });
  return { kind: transfers.length ? "transfer" : deployed ? "deploy" : "call", deployed, transfers };
}

/** Reads the vault facts from Helios. Nothing here comes from the vault backend. */
export class ChainVerifier {
  constructor(private readonly rpc: string, private readonly limits: { checkMs?: number; receiptsMs?: number } = {}) {}

  private get checkMs(): number { return this.limits.checkMs ?? 30_000; }
  client(timeout: number) {
    return createPublicClient({ chain: sepolia, transport: http(this.rpc, { timeout, retryCount: 0 }) });
  }
  // A configuration check, not a protection: the RPC names itself.
  private async head() {
    const client = this.client(this.checkMs);
    const [version, chainId] = await Promise.all([client.request({ method: "web3_clientVersion" }), client.getChainId()]);
    if (!version.startsWith("helios") || chainId !== sepolia.id) throw new VaultError("The Ethereum RPC is not Helios on Sepolia (evm_rpc_unverified).");
    const block = await client.getBlock({ blockTag: "latest" });
    if (Date.now() / 1000 - Number(block.timestamp) > MAX_HEAD_AGE_S) throw new VaultError("The latest Helios block is older than 5 minutes (evm_state_stale).");
    return { client, number: block.number, time: Number(block.timestamp) };
  }

  /** Runs `work` at one fresh block under one deadline. A failed read is evm_state_unavailable. */
  async atHead<T>(work: (client: Client, blockNumber: bigint) => Promise<T>): Promise<T> {
    try {
      return await within(this.checkMs, this.head().then(({ client, number }) => work(client, number)));
    } catch (error) {
      throw error instanceof VaultError ? error : unavailable();
    }
  }

  /** The state of a Safe at one fresh block. Without `owners`, any two owners pass. */
  async safeState(safe: Address, owners?: readonly string[]): Promise<SafeCheck> {
    try { return await within(this.checkMs, this.readSafe(safe, owners)); } catch (error) {
      throw error instanceof VaultError ? error : unavailable();
    }
  }
  private async readSafe(address: Address, expected: readonly string[] | undefined): Promise<SafeCheck> {
    const { client, number: blockNumber } = await this.head();
    const code = await client.getCode({ address, blockNumber });
    if (!code) return { block: blockNumber, deployed: false, owners: [] };
    const found = { block: blockNumber, deployed: true, owners: [] as readonly Address[] };
    if (keccak256(code) !== PROXY_RUNTIME_HASH) return { ...found, mismatch: "code" };
    const slot = (position: Hex) => client.getStorageAt({ address, slot: position, blockNumber });
    const contract = { address, abi, blockNumber } as const;
    // Settled one by one: a foreign singleton can make the calls revert, and it must be named.
    const reads = [
      slot(zeroHash), slot(GUARD_SLOT), slot(FALLBACK_HANDLER_SLOT),
      client.readContract({ ...contract, functionName: "getOwners" }),
      client.readContract({ ...contract, functionName: "getThreshold" }),
      client.readContract({ ...contract, functionName: "getModulesPaginated", args: [MODULE_SENTINEL, 10n] }),
    ] as const;
    await Promise.allSettled(reads);
    const [singleton, guard, handler, ownersRead, threshold, modules] = reads;
    const word = (value: string) => pad(value as Hex).toLowerCase();
    if ((await singleton)?.toLowerCase() !== word(PINNED.safeSingletonAddress)) return { ...found, mismatch: "singleton" };
    const owners = await ownersRead;
    const sorted = (list: readonly string[]) => list.map(item => item.toLowerCase()).sort().join();
    if (owners.length !== 2 || (expected && sorted(owners) !== sorted(expected))) return { ...found, owners, mismatch: "owners" };
    const read = { ...found, owners };
    if (await threshold !== 2n) return { ...read, mismatch: "threshold" };
    const [list, next] = await modules;
    if (list.length !== 1 || !same(list[0]!, PINNED.safe4337ModuleAddress) || !same(next, MODULE_SENTINEL)) return { ...read, mismatch: "modules" };
    if (await guard !== zeroHash) return { ...read, mismatch: "guard" };
    if ((await handler)?.toLowerCase() !== word(PINNED.safe4337ModuleAddress)) return { ...read, mismatch: "fallbackHandler" };
    return read;
  }

  /** Balances in base units at one fresh block. Never throws: what cannot be read is left out. */
  async balances(safe: Address, tokens: readonly Address[]): Promise<ChainBalances | undefined> {
    const deadline = Date.now() + this.checkMs;
    try {
      const { client, number: blockNumber } = await within(this.checkMs, this.head());
      const balances: Record<string, string> = {};
      const read = async (asset: string, work: Promise<bigint>) => {
        try { balances[asset] = String(await within(deadline - Date.now(), work)); } catch { /* The policy decides without it. */ }
      };
      await Promise.all([
        read("native", client.getBalance({ address: safe, blockNumber })),
        ...tokens.map(token => read(token.toLowerCase(),
          client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [safe], blockNumber }))),
      ]);
      return { block: String(blockNumber), balances };
    } catch {
      return undefined;
    }
  }

  /** ETH and tokens at one fresh block. Throws without the head or ETH; an unread token value is left out. */
  async holdings(safe: Address, tokens: readonly Address[]): Promise<Holdings> {
    const deadline = Date.now() + this.checkMs;
    try {
      const { client, number: blockNumber, time } = await within(this.checkMs, this.head());
      const read = <T>(work: Promise<T>) => within(deadline - Date.now(), work).catch(() => undefined);
      const [native, ...rows] = await Promise.all([
        within(deadline - Date.now(), client.getBalance({ address: safe, blockNumber })),
        ...tokens.map(async token => {
          const contract = { address: token, abi: erc20Abi, blockNumber } as const;
          const [balance, decimals] = await Promise.all([
            read(client.readContract({ ...contract, functionName: "balanceOf", args: [safe] })),
            read(client.readContract({ ...contract, functionName: "decimals" })),
          ]);
          return { balance, decimals };
        }),
      ]);
      return { block: String(blockNumber), time, native: native as bigint, tokens: rows as Holding[] };
    } catch (error) {
      throw error instanceof VaultError ? error : unavailable();
    }
  }

  /** Compares backend receipts, newest first, with the chain. Never throws. */
  async verifyReceipts(safe: string, reports: readonly ReportedReceipt[], budgetMs = Infinity): Promise<Verification[]> {
    if (!reports.length) return [];
    const deadline = Date.now() + Math.min(this.limits.receiptsMs ?? 60_000, budgetMs);
    let chain: { client: ReturnType<ChainVerifier["client"]>; number: bigint; finalized: bigint };
    try {
      chain = await within(Math.min(this.checkMs, budgetMs), this.head().then(async head =>
        ({ ...head, finalized: (await head.client.getBlock({ blockTag: "finalized" })).number })));
    } catch (error) {
      return reports.map(() => ({ verified: false, reason: reasonOf(error) }));
    }
    return Promise.all(reports.map(async (report, index): Promise<Verification> => {
      if (chain.number - BigInt(report.blockNumber) >= RECEIPT_WINDOW) return { verified: "out_of_window" };
      if (index >= MAX_VERIFIED) return { verified: "pending" };
      try {
        return await within(deadline - Date.now(), this.verifyReceipt(chain, safe, report));
      } catch (error) {
        if (error instanceof TimedOut || error instanceof TransactionReceiptNotFoundError) return { verified: "pending" };
        return { verified: false, reason: reasonOf(error) };
      }
    }));
  }
  private async verifyReceipt(chain: { client: ReturnType<ChainVerifier["client"]>; finalized: bigint }, safe: string, report: ReportedReceipt): Promise<Verification> {
    const receipt = await chain.client.getTransactionReceipt({ hash: report.transactionHash as Hex });
    const finalized = receipt.blockNumber <= chain.finalized;
    const differs = (mismatch: string): Verification => ({ verified: false, finalized, mismatch });
    if (receipt.blockNumber !== BigInt(report.blockNumber)) return differs("block");
    const log = receipt.logs.find(({ address, topics }) => same(address, PINNED.entryPoint) && topics[0] === USER_OPERATION_EVENT
      && same(topics[1] ?? "", report.userOpHash) && same(topics[2] ?? "", pad(safe as Hex)));
    if (!log) return differs("log");
    const [, success, cost, used] = decodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], log.data);
    if (success !== report.success) return differs("success");
    if (cost !== BigInt(report.actualGasCostWei)) return differs("actualGasCost");
    if (used !== BigInt(report.actualGasUsed)) return differs("actualGasUsed");
    let effect: Effect | undefined;
    try { effect = effectOf(receipt.logs, log, safe, report.userOpHash, success); } catch { /* The receipt is verified without it. */ }
    return { verified: true, finalized, ...(effect ? { effect } : {}) };
  }
}
