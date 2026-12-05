import { z } from "zod";
import { DAY_MS, readOptional, writeAtomic, type Owned } from "./ledger.js";

const amounts = z.record(z.string(), z.string().regex(/^\d+$/));
const holdSchema = z.object({
  operation: z.string().regex(/^0x[0-9a-f]{64}$/),
  spend: amounts,
  session: z.string(),
  decisionId: z.string(),
  at: z.number(),
});
export type EvmHold = z.infer<typeof holdSchema>;
export type Amounts = z.infer<typeof amounts>;

export class EvmLedger {
  constructor(private readonly file: string, private readonly owned: Owned) {}

  async read(now = Date.now()): Promise<EvmHold[]> {
    const text = await readOptional(this.file);
    if (text === undefined) return [];
    return z.object({ holds: z.array(holdSchema) }).parse(JSON.parse(text)).holds
      .filter(hold => hold.at > now - DAY_MS);
  }

  async put(hold: EvmHold): Promise<EvmHold | undefined> {
    return this.replace(hold.operation, hold);
  }

  async restore(operation: string, before: EvmHold | undefined): Promise<void> {
    await this.replace(operation, before);
  }

  private async replace(operation: string, next: EvmHold | undefined): Promise<EvmHold | undefined> {
    const holds = await this.read();
    const before = holds.find(hold => hold.operation === operation);
    const others = holds.filter(hold => hold !== before);
    await writeAtomic(this.file, JSON.stringify({ holds: next ? [...others, next] : others }), this.owned);
    return before;
  }
}

export function evmSpent(holds: EvmHold[], except?: string): Amounts {
  const sums = new Map<string, bigint>();
  for (const { operation, spend } of holds) {
    if (operation === except) continue;
    for (const [asset, amount] of Object.entries(spend)) sums.set(asset, (sums.get(asset) ?? 0n) + BigInt(amount));
  }
  return Object.fromEntries([...sums].map(([asset, sum]) => [asset, String(sum)]));
}
