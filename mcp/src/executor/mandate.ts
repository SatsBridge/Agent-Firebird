// A mandate: a file that only the operator writes. It narrows; it never widens.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getAddress } from "viem";
import { parse } from "yaml";
import { z } from "zod";
import { address, uint256 } from "../vault/security.js";

export const NAME = /^[a-z0-9-]{1,32}$/;
export const amount = uint256.refine(value => BigInt(value) > 0n);

const mandateSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  enabled: z.boolean(),
  token_in: address,
  token_out: address,
  max_amount: amount,
  min_interval_minutes: z.number().int().min(1).max(525_600),
  total_budget: amount,
  min_rate: z.object({ in: amount, out: amount }).strict(),
  confirm: z.enum(["finalized", "verified"]).default("finalized"),
  valid_until: z.iso.datetime({ offset: true }),
  // For the client: the executor does not read it.
  params: z.record(z.string(), z.unknown()).optional(),
}).strict().refine(found => getAddress(found.token_in) !== getAddress(found.token_out));
export type Mandate = z.infer<typeof mandateSchema>;
export type Loaded = { status: "off" } | { status: "invalid" } | { status: "ok"; mandate: Mandate; revision: string };

/** Read before every use: the operator may change the file at any time. */
export async function loadMandate(dir: string, name: string): Promise<Loaded> {
  try {
    if (!NAME.test(name)) return { status: "off" };
    const mandate = mandateSchema.parse(parse(await readFile(`${dir}/${name}.yaml`, "utf8")));
    return { status: "ok", mandate, revision: createHash("sha256").update(JSON.stringify(mandate)).digest("hex") };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "off" : "invalid" };
  }
}

export function blockedBy(mandate: Mandate, now: number): "disabled" | "expired" | undefined {
  if (!mandate.enabled) return "disabled";
  return now >= Date.parse(mandate.valid_until) ? "expired" : undefined;
}

export const meetsRate = ({ min_rate: rate }: Mandate, amountIn: bigint, minimumOut: bigint): boolean =>
  minimumOut * BigInt(rate.in) >= amountIn * BigInt(rate.out);
