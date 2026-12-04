import { readFile } from "node:fs/promises";
import { getAddress, zeroAddress } from "viem";
import { parse } from "yaml";
import { z } from "zod";

const unique = (values: string[]) => new Set(values).size === values.length;
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/)
  .refine(value => value !== zeroAddress && value === getAddress(value)).transform(value => getAddress(value));
const token = z.object({
  address,
  symbol: z.string().regex(/^[A-Za-z0-9.-]{1,12}$/).refine(value => value.toUpperCase() !== "ETH"),
  decimals: z.number().int().min(0).max(77),
}).strict();
const registry = z.object({
  version: z.literal(1),
  chain_id: z.literal(11155111),
  tokens: z.array(token).max(32)
    .refine(list => unique(list.map(item => item.address)) && unique(list.map(item => item.symbol.toUpperCase()))),
}).strict();

export type Token = z.infer<typeof token>;

export const tokensPath = (env: NodeJS.ProcessEnv) => env.TOKENS_CONFIG || "/etc/firebird/tokens.yaml";

/** The operator token registry, or nothing if any part of it is wrong. */
export async function loadTokens(path: string): Promise<Token[] | undefined> {
  try {
    return registry.parse(parse(await readFile(path, "utf8"))).tokens;
  } catch {
    return undefined;
  }
}
