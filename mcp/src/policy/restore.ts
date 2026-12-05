import { isDeepStrictEqual } from "node:util";
import type { PhoenixdClient } from "../phoenixd/client.js";
import type { Hold, Ledger } from "./ledger.js";

type Status = Awaited<ReturnType<PhoenixdClient["getOutgoingByHash"]>>;
export type Finding = { hold: Hold; status: Status };

/** What Phoenixd says about the open holds. Writes nothing. */
export async function probe(ledger: Ledger, phoenixd: PhoenixdClient, active: (hash: string) => boolean): Promise<Finding[]> {
  const found: Finding[] = [];
  for (const hold of await ledger.read()) {
    if (hold.status === "settled" || active(hold.paymentHash)) continue;
    const status = await phoenixd.getOutgoingByHash(hold.paymentHash).catch(() => undefined);
    if (status) found.push({ hold, status });
  }
  return found;
}

/** A finding counts only for the hold that was read. A payment that Phoenixd does not know stays held. */
export async function apply(ledger: Ledger, found: Finding[], current: (hash: string) => boolean): Promise<void> {
  for (const { hold, status } of found) {
    if (!current(hold.paymentHash)) continue;
    const now = (await ledger.read()).find(other => other.paymentHash === hold.paymentHash);
    if (!isDeepStrictEqual(now, hold)) continue;
    if (status.status === "succeeded") await ledger.settle(hold.paymentHash, status.sentSat);
    else if (status.status === "failed") await ledger.restore(hold.paymentHash, undefined);
  }
}

export async function restore(ledger: Ledger, phoenixd: PhoenixdClient): Promise<void> {
  await ledger.change(holds => {
    for (const hold of holds.values()) if (hold.status === "open") hold.status = "unknown";
  });
  await apply(ledger, await probe(ledger, phoenixd, () => false), () => true);
}
