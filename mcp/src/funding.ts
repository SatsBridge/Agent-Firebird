import type { PhoenixdClient } from "./phoenixd/client.js";

const PROBE_SAT = 100_000;
// The estimate can be low: the mining fee settles when the channel opens.
const SAFETY_FACTOR = 2;

const NOTES = [
  "Liquidity figures are estimates, not quotes: the mining fee settles against the fee market when a channel opens or grows.",
  "A deposit smaller than the liquidity it needs becomes non-refundable fee credit, not balance.",
  "feeCreditSat cannot be spent; it only offsets future fees.",
];

type Node = Pick<PhoenixdClient, "getInfo" | "estimateLiquidityFees">;

const inboundOf = async (client: Node) => {
  const { channels } = await client.getInfo();
  return { channels, inbound: channels.reduce((sum, channel) => sum + (channel.inboundLiquiditySat ?? 0), 0) };
};

/** The smallest deposit that is not swallowed by the liquidity it needs. */
async function minimumDeposit(client: Node, inbound: number): Promise<number> {
  if (inbound >= PROBE_SAT) return 1;
  const { miningFeeSat, serviceFeeSat } = await client.estimateLiquidityFees(PROBE_SAT);
  return Math.ceil((miningFeeSat + serviceFeeSat) * SAFETY_FACTOR);
}

export async function fundingInfo(client: PhoenixdClient) {
  const [{ balanceSat, feeCreditSat }, { channels, inbound }, bolt12Offer, lightningAddress, swapIn] = await Promise.all([
    client.getBalance(), inboundOf(client), client.getOffer(), client.getLnAddress(), client.getSwapInAddress(),
  ]);
  return {
    balanceSat, feeCreditSat, hasChannel: channels.length > 0, inboundLiquiditySat: inbound,
    minimumDepositSat: await minimumDeposit(client, inbound),
    bolt12Offer, ...(lightningAddress ? { lightningAddress } : {}), swapInAddress: swapIn.address, notes: NOTES,
  };
}

/** Warnings for a receiving invoice. Never throws: the invoice matters more. */
export async function depositWarnings(client: Node, amountSat: number | undefined): Promise<string[]> {
  if (amountSat === undefined) return [];
  try {
    const { inbound } = await inboundOf(client);
    if (amountSat <= inbound) return [];
    const minimum = await minimumDeposit(client, inbound);
    if (amountSat >= minimum) return [];
    return [`A payment of ${amountSat} sat may be consumed by liquidity fees and become non-refundable fee credit. The estimated minimum deposit is ${minimum} sat.`];
  } catch {
    return ["The minimum deposit was not checked: liquidity data could not be read."];
  }
}
