import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

export const DAY_MS = 86_400_000;
const sat = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const holdSchema = z.object({
  paymentHash: z.string().regex(/^[0-9a-f]{64}$/),
  paymentId: z.string().optional(),
  tool: z.string(),
  session: z.string(),
  decisionId: z.string(),
  sat,
  status: z.enum(["open", "unknown", "settled"]),
  at: z.number(),
  settledAt: z.number().optional(),
});
export type Hold = z.infer<typeof holdSchema>;

/** Throws unless this process still holds the spend lock. */
export type Owned = () => Promise<void>;

/** One writer only: the holder of the spend lock. */
export class Ledger {
  sessionSat = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string, private readonly session: string, private readonly owned: Owned) {}

  async read(now = Date.now()): Promise<Hold[]> {
    const text = await readOptional(this.file);
    if (text === undefined) return [];
    return z.object({ holds: z.array(holdSchema) }).parse(JSON.parse(text)).holds
      .filter(hold => hold.status !== "settled" || (hold.settledAt ?? hold.at) > now - DAY_MS);
  }

  change<T>(edit: (holds: Map<string, Hold>) => T): Promise<T> {
    const result = this.queue.then(async () => {
      const holds = new Map((await this.read()).map(hold => [hold.paymentHash, hold]));
      const value = edit(holds);
      await this.write([...holds.values()]);
      return value;
    });
    this.queue = result.catch(() => {});
    return result;
  }

  put(hold: Hold): Promise<void> {
    return this.change(holds => { holds.set(hold.paymentHash, hold); });
  }

  restore(paymentHash: string, before: Hold | undefined): Promise<void> {
    return this.change(holds => {
      if (before) holds.set(paymentHash, before);
      else holds.delete(paymentHash);
    });
  }

  async settle(paymentHash: string, amount: number | undefined, paymentId?: string): Promise<void> {
    const added = await this.change(holds => {
      const hold = holds.get(paymentHash);
      if (!hold || hold.status === "settled") return undefined;
      const settled: Hold = { ...hold, status: "settled", sat: amount ?? hold.sat, settledAt: Date.now(), ...(paymentId ? { paymentId } : {}) };
      holds.set(paymentHash, settled);
      return settled;
    });
    if (added?.session === this.session) this.sessionSat += added.sat;
  }

  private write(holds: Hold[]): Promise<void> {
    return writeAtomic(this.file, JSON.stringify({ holds }), this.owned);
  }
}

export async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeAtomic(file: string, text: string, owned: Owned): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx", flush: true });
    await owned();
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
