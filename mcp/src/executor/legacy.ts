// The files of the DCA that ran inside the server, as it wrote them. Read once, to move.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getAddress } from "viem";
import { parse } from "yaml";
import { z } from "zod";
import { address } from "../vault/security.js";
import { amount } from "./mandate.js";

const units = z.string().regex(/^\d+$/);
const time = z.number().int().nonnegative();

const tickSchema = z.object({
  at: time, mandateId: z.string(), mode: z.enum(["enforce", "observe", "paper"]), amountIn: units,
  outcome: z.enum(["open", "bought", "reverted", "not_bought", "refused", "paper", "unknown"]),
  code: z.string().optional(), reason: z.string().optional(), userOpHash: z.string().optional(), paymentHash: z.string().optional(),
  decisionId: z.string().optional(), paymentStarted: z.boolean().optional(), feeSat: z.number().optional(),
  expectedOut: units.optional(), minimumOut: units.optional(), txHash: z.string().optional(), refundPending: z.boolean().optional(),
  baseAmount: units.optional(), intervalMinutes: z.number().int().positive().optional(), sizing: z.string().optional(),
}).strict();
const planSchema = z.object({ amountIn: amount, intervalMinutes: z.number().int().min(1).max(525_600), budget: amount }).strict();
export const legacyState = z.object({
  version: z.literal(1), plan: planSchema.optional(),
  paused: z.object({ agent: time.optional(), failures: time.optional() }).strict(),
  failures: time, lastTickAt: time.optional(), safe: z.string().optional(),
  price: z.object({ count: time, since: time, mandate: z.string() }).strict().optional(),
  mandates: z.record(z.string(), z.object({ spent: units, paper: units, buys: time, guaranteedOut: units, nextEligibleAt: time }).strict()),
  ticks: z.array(tickSchema),
}).strict();

// The order of the keys is part of the fingerprint.
const goalSchema = z.object({
  kind: z.enum(["spend", "receive"]), amount, deadline: z.iso.datetime({ offset: true }), catch_up: z.boolean(),
  priority: z.enum(["price", "deadline", "amount"]), tick_every_minutes: z.number().int().min(1).max(1440),
}).strict();
const mandateSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/), enabled: z.boolean(), token_in: address, token_out: address,
  max_amount: amount, min_interval_minutes: z.number().int().min(1).max(525_600), total_budget: amount,
  min_rate: z.object({ in: amount, out: amount }).strict(), confirm: z.enum(["finalized", "verified"]).default("finalized"),
  valid_until: z.iso.datetime({ offset: true }), goal: goalSchema.optional(),
}).strict().refine(found => getAddress(found.token_in) !== getAddress(found.token_out));

/** The old mandate and the fingerprint under which a series of refusals was counted. */
export async function legacyMandate(file: string): Promise<{ goal: boolean; fingerprint: string } | undefined> {
  try {
    const mandate = mandateSchema.parse(parse(await readFile(file, "utf8")));
    return { goal: !!mandate.goal, fingerprint: createHash("sha256").update(JSON.stringify(mandate)).digest("hex") };
  } catch {
    return undefined;
  }
}
