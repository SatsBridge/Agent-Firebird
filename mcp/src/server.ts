import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  PaymentFailedError,
  PaymentUnknownError,
  PhoenixdClient,
} from "./phoenixd/client.js";

import { VaultClient } from "./vault/client.js";
import { authUrl, VaultError } from "./vault/lnurl.js";
import { challenge, wireCall } from "./vault/security.js";

const sats = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const invoice = z.string().min(1).max(16_384);

export function createServer(client: PhoenixdClient, vault?: VaultClient): McpServer {
  const server = new McpServer({ name: "firebird-phoenixd", version: "0.1.0" });

  function tool<T extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: T,
    readOnly: boolean,
    work: (args: z.infer<z.ZodObject<T>>) => Promise<unknown>,
  ): void {
    server.registerTool(name, {
      description,
      inputSchema: z.object(shape).strict(),
      annotations: {
        readOnlyHint: readOnly,
        destructiveHint: !readOnly,
        openWorldHint: true,
      },
    }, async (args) => {
      try {
        const result = await work(args);
        return { content: [{ type: "text", text: JSON.stringify(result ?? { ok: true }) }] };
      } catch (error) {
        // Upstream bodies can contain credentials, preimages, or callback data.
        const message = error instanceof PaymentUnknownError
          ? "Payment outcome unknown. Check get_outgoing_by_hash before taking further action. Funds may have left."
          : error instanceof PaymentFailedError
            ? "Phoenixd reported a payment failure. Check get_outgoing_by_hash for its current status."
            : error instanceof VaultError
              ? error.message
              : "Request failed. Check service connectivity and input.";
        return { isError: true, content: [{ type: "text", text: message }] };
      }
    });
  }

  tool("get_info", "Read Phoenixd node information.", {}, true, () => client.getInfo());
  tool("get_balance", "Read spendable balance and fee credit in satoshis.", {}, true, () => client.getBalance());
  tool("get_offer", "Read the reusable BOLT12 offer.", {}, true, () => client.getOffer());
  tool("get_ln_address", "Read the Lightning address when available.", {}, true, () => client.getLnAddress());
  tool("get_swap_in_address", "Read the on-chain deposit address.", {}, true, () => client.getSwapInAddress());
  tool("estimate_liquidity_fees", "Estimate liquidity fees in satoshis.", { amountSat: sats }, true,
    ({ amountSat }) => client.estimateLiquidityFees(amountSat));
  tool("decode_invoice", "Decode a BOLT11 invoice. The returned amount is in millisatoshis.", { invoice }, true,
    ({ invoice }) => client.decodeInvoice(invoice));
  tool("create_invoice", "Create a receiving BOLT11 invoice.", {
    description: z.string().max(512),
    amountSat: sats.optional(),
    expirySeconds: sats.optional(),
    externalId: z.string().max(128).optional(),
  }, false, (args) => client.createInvoice(args));
  tool("pay_invoice", "Pay a BOLT11 invoice directly. This spends wallet funds without spending limits or approval rules. An unknown outcome requires a status lookup.", {
    invoice, amountSat: sats.optional(),
  }, false, async ({ invoice, amountSat }) => {
    const paid = await client.payInvoice(invoice, amountSat);
    const { paymentPreimage: _preimage, ...result } = paid;
    return result;
  });
  tool("get_outgoing_by_hash", "Look up a payment outcome using its payment hash.", {
    paymentHash: z.string().regex(/^[0-9a-fA-F]{64}$/),
  }, true, ({ paymentHash }) => client.getOutgoingByHash(paymentHash));
  tool("list_outgoing", "List outgoing payments. Fees are returned in satoshis.", {
    from: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    to: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    includeUnsuccessful: z.boolean().optional(),
  }, true, (args) => client.listOutgoing(args));
  tool("lnurl_auth", "Sign an LNURL-auth challenge and send it to the callback. This grants signing authority to the caller.", {
    lnurl: z.string().min(1).max(4096),
  }, false, ({ lnurl }) => { authUrl(lnurl); return client.lnurlAuth(lnurl); });
  if (vault) {
    tool("vault_status", "Log in through LNURL-auth and return the validated Sepolia Safe address. May request a login signature.", {}, false, () => vault.status());
    tool("get_vault_balance", "Read the vault's native ETH balance at the finalized block. May log in first.", {}, false, () => vault.balance());
    tool("prepare_batch", "Prepare 1–20 EVM CALLs from the vault. Verify calldata, Safe and EntryPoint hashes, deployment and fee invoice. Signs only login; does not pay or sign the operation. Values are decimal wei strings.", {
      calls: z.array(wireCall).min(1).max(20),
    }, false, ({ calls }) => vault.prepare(calls));
    tool("commit", "Sign and pay a previously verified batch. Spends Lightning funds. An unknown payment or EVM result must be reconciled before preparing a replacement. Idempotent within this MCP process.", {
      accAbstOpK1: challenge, waitMs: z.number().int().min(0).max(60_000).default(30_000),
    }, false, ({ accAbstOpK1, waitMs }) => vault.commit(accAbstOpK1, waitMs));
    tool("get_receipts", "Read cached vault UserOperation receipts without a chain rescan. May log in first. Receipts are backend reports, not independently verified chain proofs.", {}, false, () => vault.receipts());
    server.server.onclose = () => vault.close();
  }
  return server;
}
