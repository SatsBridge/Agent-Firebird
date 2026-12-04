import type { OutgoingPayment, PhoenixdClient } from "../phoenixd/client.js";
import { DAY_MS, type Hold } from "./ledger.js";

export const normalizeInvoice = (raw: string): string => raw.trim().replace(/^lightning:/i, "");

const PAGE_SIZE = 200;
const MAX_PAGES = 50;
const WALLET_SUBTYPES: ReadonlySet<string> = new Set(["auto_liquidity", "manual_liquidity"]);

export async function history(phoenixd: PhoenixdClient, now = Date.now()): Promise<OutgoingPayment[]> {
  const rows = new Map<string, OutgoingPayment>();
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = await phoenixd.listOutgoing({ from: now - DAY_MS, to: now, limit: PAGE_SIZE, offset });
    const before = rows.size;
    for (const row of batch) rows.set(row.paymentId, row);
    if (rows.size === before) return [...rows.values()];
    offset += batch.length;
  }
  throw new Error("payment history too long to read");
}

export function dailySpend(rows: OutgoingPayment[], holds: Hold[]): number {
  const paid = rows.filter(row => row.isPaid && !(row.subType && WALLET_SUBTYPES.has(row.subType)));
  const seen = new Set(rows.filter(row => row.isPaid).flatMap(row => [row.paymentId, row.paymentHash]));
  const missing = holds.filter(hold => hold.status === "settled" && !seen.has(hold.paymentHash) && !(hold.paymentId && seen.has(hold.paymentId)));
  return Math.ceil(paid.reduce((total, row) => total + row.sentSat, 0) + missing.reduce((total, hold) => total + hold.sat, 0));
}

export const heldSpend = (holds: Hold[], except?: string): number =>
  holds.filter(hold => hold.status !== "settled" && hold.paymentHash !== except).reduce((total, hold) => total + hold.sat, 0);
