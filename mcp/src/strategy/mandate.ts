// The DCA mandate: a file that only the operator writes. It narrows; it never widens.
import { readFile } from "node:fs/promises";
import { getAddress } from "viem";
import { parse } from "yaml";
import { z } from "zod";
import { address, uint256 } from "../vault/security.js";

export const amount = uint256.refine(value => BigInt(value) > 0n);
export const planSchema = z.object({ amountIn: amount, intervalMinutes: z.number().int().min(1).max(525_600), budget: amount }).strict();
export type Plan = z.infer<typeof planSchema>;

const goalSchema = z.object({
  kind: z.enum(["spend", "receive"]),
  amount,
  deadline: z.iso.datetime({ offset: true }),
  catch_up: z.boolean(),
  priority: z.enum(["price", "deadline", "amount"]),
  tick_every_minutes: z.number().int().min(1).max(1440),
}).strict();
export type Goal = z.infer<typeof goalSchema>;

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
  goal: goalSchema.optional(),
}).strict().refine(found => getAddress(found.token_in) !== getAddress(found.token_out));
export type Mandate = z.infer<typeof mandateSchema>;
export type Loaded = { status: "off" } | { status: "invalid" } | { status: "ok"; mandate: Mandate };

/** Read before every use: the operator may change the file at any time. */
export async function loadMandate(dir: string): Promise<Loaded> {
  try {
    return { status: "ok", mandate: mandateSchema.parse(parse(await readFile(`${dir}/dca.yaml`, "utf8"))) };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "off" : "invalid" };
  }
}

export function blockedBy(mandate: Mandate, now: number): "disabled" | "expired" | undefined {
  if (!mandate.enabled) return "disabled";
  return now >= Date.parse(mandate.valid_until) ? "expired" : undefined;
}

export type PlanError = "amount_above_mandate" | "interval_below_mandate" | "budget_above_mandate" | "amount_above_budget";

export function planError(plan: Plan, mandate: Mandate): PlanError | undefined {
  if (BigInt(plan.amountIn) > BigInt(mandate.max_amount)) return "amount_above_mandate";
  if (plan.intervalMinutes < mandate.min_interval_minutes) return "interval_below_mandate";
  if (BigInt(plan.budget) > BigInt(mandate.total_budget)) return "budget_above_mandate";
  return BigInt(plan.amountIn) > BigInt(plan.budget) ? "amount_above_budget" : undefined;
}

export const meetsRate = ({ min_rate: rate }: Mandate, amountIn: bigint, minimumOut: bigint): boolean =>
  minimumOut * BigInt(rate.in) >= amountIn * BigInt(rate.out);
