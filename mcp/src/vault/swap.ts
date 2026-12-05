// Uniswap v3 single-hop swaps on Sepolia: quote, floor and wire calls. The policy engine judges them.
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, parseAbi, type Address, type Hex } from "viem";
import type { ChainVerifier, Client } from "./chain.js";
import { VaultError } from "./lnurl.js";
import { same, type WireCall } from "./security.js";

export const SWAP_ROUTER: Address = "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E"; // SwapRouter02
export const QUOTER_V2: Address = "0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3";
export const WETH: Address = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
export const FEE_TIERS = [100, 500, 3000, 10_000] as const;
export const DEADLINE_S = 20 * 60;
export const DEFAULT_SLIPPAGE_BPS = 100;
// The router reads address(1) as its caller: the Safe.
const MSG_SENDER: Address = "0x0000000000000000000000000000000000000001";
const BPS = 10_000n;

const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const routerAbi = parseAbi([
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256)",
  "function refundETH() payable",
]);

export type Swap = { tokenIn: "native" | Address; tokenOut: Address; amountIn: bigint; fee: number };
export type SnapshotQuote = { token_in: string; token_out: string; fee: number; amount_in: string; amount_out: string; block: string };
export type SwapRequest = { tokenIn: "native" | Address; tokenOut: Address; amountIn: string; slippageBps?: number | undefined; minOut?: string | undefined };
export type SwapPlan = {
  calls: WireCall[]; quotes: SnapshotQuote[];
  expectedOut: string; minimumOut: string; feeTier: number; deadline: number; quoteBlock: string;
};

const routed = (token: Swap["tokenIn"]): Address => token === "native" ? WETH : token;

/** The smallest output that stays within the slippage. Rounded up: the policy compares without a division. */
export const floorOf = (quoted: bigint, slippageBps: number): bigint =>
  (quoted * (BPS - BigInt(slippageBps)) + BPS - 1n) / BPS;

export function swapCalls({ tokenIn, tokenOut, amountIn, fee }: Swap, floor: bigint, deadline: bigint): WireCall[] {
  const native = tokenIn === "native";
  const inner: Hex[] = [encodeFunctionData({ abi: routerAbi, functionName: "exactInputSingle", args: [{
    tokenIn: routed(tokenIn), tokenOut, fee, recipient: MSG_SENDER, amountIn, amountOutMinimum: floor, sqrtPriceLimitX96: 0n,
  }] })];
  // A pool may leave input unused, so the router gives native back and keeps no allowance.
  if (native) inner.push(encodeFunctionData({ abi: routerAbi, functionName: "refundETH" }));
  const swap = { to: SWAP_ROUTER, value: native ? String(amountIn) : "0", data: encodeFunctionData({ abi: routerAbi, functionName: "multicall", args: [deadline, inner] }) };
  if (native) return [swap];
  const approve = (amount: bigint) => ({ to: tokenIn, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [SWAP_ROUTER, amount] }) });
  return [approve(amountIn), swap, approve(0n)];
}

function readSwap(data: Hex): Swap | undefined {
  try {
    const outer = decodeFunctionData({ abi: routerAbi, data });
    if (outer.functionName !== "multicall") return undefined;
    const inner = outer.args[1];
    const swap = decodeFunctionData({ abi: routerAbi, data: inner[0]! });
    if (swap.functionName !== "exactInputSingle") return undefined;
    const { tokenIn, tokenOut, amountIn, fee } = swap.args[0];
    return { tokenIn: inner.length === 2 ? "native" : tokenIn, tokenOut, amountIn, fee };
  } catch {
    return undefined;
  }
}

/** The swaps that need a quote, each once. The shape of the calls is for the policy to judge. */
export function swapsOf(calls: readonly { to: string; data: string }[]): Swap[] {
  const found = new Map<string, Swap>();
  for (const call of calls) {
    const swap = same(call.to, SWAP_ROUTER) ? readSwap(call.data as Hex) : undefined;
    if (swap) found.set([swap.tokenIn, swap.tokenOut, swap.amountIn, swap.fee].join().toLowerCase(), swap);
  }
  return [...found.values()];
}

const TRANSPORT = new Set(["HttpRequestError", "TimeoutError", "WebSocketRequestError"]);
const REVERT = new Set(["ContractFunctionRevertedError", "ExecutionRevertedError", "AbiDecodingZeroDataError", "AbiDecodingDataSizeTooSmallError"]);

/** True only for an absent pool. An unknown failure is not one, so it fails the quote. */
function isNoPool(error: unknown): boolean {
  const chain: Error[] = [];
  for (let current = error; chain.length < 10 && current instanceof Error; current = current.cause) chain.push(current);
  if (chain.some(link => TRANSPORT.has(link.name))) return false;
  return chain.some(link => REVERT.has(link.name) || /execution reverted/i.test(link.message));
}

async function quoteOne(client: Client, blockNumber: bigint, { tokenIn, tokenOut, amountIn, fee }: Swap): Promise<bigint | undefined> {
  try {
    const { result } = await client.simulateContract({ address: QUOTER_V2, abi: quoterAbi, functionName: "quoteExactInputSingle", blockNumber,
      args: [{ tokenIn: routed(tokenIn), tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }] });
    return result[0] > 0n ? result[0] : undefined;
  } catch (error) {
    if (isNoPool(error)) return undefined;
    throw error;
  }
}

const row = ({ tokenIn, tokenOut, amountIn, fee }: Swap, amountOut: bigint, block: bigint): SnapshotQuote => ({
  token_in: tokenIn.toLowerCase(), token_out: tokenOut.toLowerCase(), fee, amount_in: String(amountIn), amount_out: String(amountOut), block: String(block),
});

/** Fresh quotes at one block. A swap whose pool reverts has no row. */
export function quoteSwaps(chain: ChainVerifier, swaps: readonly Swap[]): Promise<SnapshotQuote[]> {
  return chain.atHead(async (client, block) => {
    const rows = await Promise.all(swaps.map(async swap => {
      const out = await quoteOne(client, block, swap);
      return out === undefined ? [] : [row(swap, out, block)];
    }));
    return rows.flat();
  });
}

export async function planSwap(chain: ChainVerifier, request: SwapRequest, slippageBps: number, now = Date.now()): Promise<SwapPlan> {
  const tokenIn = request.tokenIn === "native" ? request.tokenIn : getAddress(request.tokenIn);
  const tokenOut = getAddress(request.tokenOut);
  if (tokenIn !== "native" && same(tokenIn, tokenOut)) throw new VaultError("A swap needs two different assets.");
  const amountIn = BigInt(request.amountIn);
  const { best, block } = await chain.atHead(async (client, block) => {
    const quoted = await Promise.all(FEE_TIERS.map(async fee => {
      const swap: Swap = { tokenIn, tokenOut, amountIn, fee };
      return { swap, out: await quoteOne(client, block, swap) };
    }));
    let best: { swap: Swap; out: bigint } | undefined;
    for (const { swap, out } of quoted) if (out !== undefined && (!best || out > best.out)) best = { swap, out };
    return { best, block };
  });
  if (!best) throw new VaultError("No Uniswap v3 pool quotes this pair and amount (no_swap_route).");
  const slipped = floorOf(best.out, slippageBps);
  const asked = BigInt(request.minOut ?? 0);
  const floor = asked > slipped ? asked : slipped;
  const deadline = Math.floor(now / 1000) + DEADLINE_S;
  return { calls: swapCalls(best.swap, floor, BigInt(deadline)), quotes: [row(best.swap, best.out, block)],
    expectedOut: String(best.out), minimumOut: String(floor), feeTier: best.swap.fee, deadline, quoteBlock: String(block) };
}
