import type { PhoenixdClient } from "../phoenixd/client.js";
import type { Ledger } from "./ledger.js";

/** A payment that Phoenixd does not know stays held. */
export async function reconcile(ledger: Ledger, phoenixd: PhoenixdClient, active: (hash: string) => boolean): Promise<void> {
  for (const hold of await ledger.read()) {
    if (hold.status === "settled" || active(hold.paymentHash)) continue;
    const status = await phoenixd.getOutgoingByHash(hold.paymentHash).catch(() => undefined);
    if (active(hold.paymentHash)) continue;
    if (status?.status === "succeeded") await ledger.settle(hold.paymentHash, status.sentSat);
    else if (status?.status === "failed") await ledger.restore(hold.paymentHash, undefined);
  }
}

export async function restore(ledger: Ledger, phoenixd: PhoenixdClient): Promise<void> {
  await ledger.change(holds => {
    for (const hold of holds.values()) if (hold.status === "open") hold.status = "unknown";
  });
  await reconcile(ledger, phoenixd, () => false);
}
