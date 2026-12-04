import { encodeFunctionData, erc20Abi } from "viem";
import { z } from "zod";
import { address, uint256, wireCall, type WireCall } from "./security.js";

const transfer = z.object({
  op: z.literal("transfer"),
  asset: z.union([z.literal("native"), address]),
  to: address,
  amount: uint256,
}).strict().transform(({ asset, to, amount }): WireCall => asset === "native"
  ? { to, value: amount, data: "0x" }
  : { to: asset, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, BigInt(amount)] }) });

export const batchCall = z.union([wireCall, transfer]);
