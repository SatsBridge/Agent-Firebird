import { z } from "zod";

const balanceSchema = z.object({
  balanceSat: z.number(),
  feeCreditSat: z.number(),
});

const channelSchema = z.object({
  state: z.string(),
  channelId: z.string().nullable().optional(),
  balanceSat: z.number().nullable().optional(),
  inboundLiquiditySat: z.number().nullable().optional(),
  capacitySat: z.number().nullable().optional(),
});

const nodeInfoSchema = z.object({
  nodeId: z.string(),
  channels: z.array(channelSchema),
  chain: z.string(),
  blockHeight: z.number().nullable(),
  version: z.string(),
});

const swapInAddressSchema = z.object({
  address: z.string(),
  index: z.number(),
});

/**
 * What phoenixd expects to charge to buy the inbound liquidity a payment of
 * this size needs. An estimate, emphatically not a quote - see
 * `estimateLiquidityFees`.
 */
const liquidityFeesSchema = z.object({
  miningFeeSat: z.number(),
  serviceFeeSat: z.number(),
});

const generatedInvoiceSchema = z.object({
  amountSat: z.number().nullable().optional(),
  paymentHash: z.string(),
  serialized: z.string(),
});

/**
 * What a bolt11 invoice actually says. Decoding costs nothing and moves no
 * money. The caller can inspect an invoice before requesting payment.
 */
const decodedInvoiceSchema = z.object({
  chain: z.string(),
  amount: z.number().nullable().optional(),
  paymentHash: z.string(),
  description: z.string().nullable().optional(),
  expirySeconds: z.number().nullable().optional(),
});

const paymentSentSchema = z.object({
  recipientAmountSat: z.number(),
  routingFeeSat: z.number(),
  paymentId: z.string(),
  paymentHash: z.string(),
  paymentPreimage: z.string(),
});

const paymentFailedSchema = z.object({
  paymentHash: z.string().nullable().optional(),
  reason: z.string(),
});

/**
 * `GET /payments/outgoingbyhash/{hash}` (phoenixd `Api.kt`), serialised by
 * `ApiType.OutgoingPayment` (`Json.kt`) with `explicitNulls = false`, so a
 * null field is absent rather than `null`.
 *
 * The serialiser does not name the status. It is recoverable from two fields:
 * `isPaid` is true only for `Succeeded`; `completedAt` is set for both
 * `Succeeded` and `Failed` and absent for `Pending` (lightning-kmp
 * `LightningOutgoingPayment.completedAt = (status as? Completed)?.completedAt`).
 * `sent` is in satoshi and includes the fee; `fees` is in millisatoshi.
 */
const outgoingPaymentSchema = z.object({
  type: z.literal("outgoing_payment"),
  paymentHash: z.string().nullable().optional(),
  isPaid: z.boolean(),
  sent: z.number(),
  fees: z.number(),
  completedAt: z.number().nullable().optional(),
});

/**
 * One row of `GET /payments/outgoing` (phoenixd `Api.kt`), serialised by the
 * same `ApiType.OutgoingPayment` as the by-hash lookup and therefore sharing
 * its conventions: `sent` is satoshi and already includes the fee, `fees` is
 * millisatoshi, `completedAt` is absent while the payment is pending.
 *
 * `subType` distinguishes the different kinds of outgoing payment:
 * `lightning` is a payment the agent asked for, `auto_liquidity` is phoenixd
 * buying channel capacity on its own. Verified on the live node 22.09.2026.
 *
 * Unlisted fields - `preimage`, `invoice` - are dropped by zod and never
 * leave this module.
 */
const outgoingPaymentRowSchema = z.object({
  type: z.literal("outgoing_payment"),
  subType: z.string().nullable().optional(),
  paymentId: z.string(),
  paymentHash: z.string().nullable().optional(),
  txId: z.string().nullable().optional(),
  isPaid: z.boolean(),
  sent: z.number(),
  fees: z.number(),
  completedAt: z.number().nullable().optional(),
});

/**
 * `GET /payments/incoming/{hash}` (phoenixd 0.9.3). An unknown hash is HTTP
 * 404. Unlisted fields - `preimage`, `invoice`, `description` - are dropped
 * by zod and never leave this module. Checked on the live node 2026-12-03.
 */
const incomingPaymentSchema = z.object({
  type: z.literal("incoming_payment"),
  isPaid: z.boolean(),
  isExpired: z.boolean().nullable().optional(),
  receivedSat: z.number(),
  expiresAt: z.number().nullable().optional(),
  completedAt: z.number().nullable().optional(),
});

/**
 * One row of `GET /payments/incoming` (phoenixd 0.9.3 `ApiType.IncomingPayment`).
 * `fees` is millisatoshi. Unlisted fields - `preimage`, `invoice`,
 * `payerKey` - are dropped by zod and never leave this module.
 */
const incomingPaymentRowSchema = z.object({
  type: z.literal("incoming_payment"),
  subType: z.string().nullable().optional(),
  paymentHash: z.string(),
  externalId: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  payerNote: z.string().nullable().optional(),
  isPaid: z.boolean(),
  isExpired: z.boolean().nullable().optional(),
  requestedSat: z.number().nullable().optional(),
  receivedSat: z.number(),
  fees: z.number(),
  expiresAt: z.number().nullable().optional(),
  completedAt: z.number().nullable().optional(),
  createdAt: z.number(),
});

/**
 * `GET /payments/outgoing/{uuid}`: a Lightning payment or an on-chain one
 * (splice-out, CPFP, liquidity purchase, channel close). On-chain records
 * carry `txId` and are always `isPaid`. `fees` is millisatoshi.
 */
const outgoingByIdSchema = outgoingPaymentRowSchema.extend({
  txId: z.string().nullable().optional(),
});

/** `POST /decodeoffer`. Only the fields a payer needs; paths are dropped. */
const decodedOfferSchema = z.object({
  chain: z.string(),
  amount: z.number().nullable().optional(),
  description: z.string().nullable().optional(),
  issuer: z.string().nullable().optional(),
});

export type Balance = z.infer<typeof balanceSchema>;
export type Channel = z.infer<typeof channelSchema>;
export type NodeInfo = z.infer<typeof nodeInfoSchema>;
export type SwapInAddress = z.infer<typeof swapInAddressSchema>;
export type LiquidityFees = z.infer<typeof liquidityFeesSchema>;
export type GeneratedInvoice = z.infer<typeof generatedInvoiceSchema>;
export type PaymentSent = z.infer<typeof paymentSentSchema>;
export type DecodedInvoice = z.infer<typeof decodedInvoiceSchema>;
export type DecodedOffer = z.infer<typeof decodedOfferSchema>;

/** An incoming payment or unpaid invoice, without preimage or invoice. */
export type IncomingPayment = {
  readonly paymentHash: string;
  readonly subType: string | undefined;
  readonly externalId: string | undefined;
  /** Our own invoice description, or the payer's note for BOLT12. */
  readonly description: string | undefined;
  readonly payerNote: string | undefined;
  readonly isPaid: boolean;
  readonly isExpired: boolean;
  readonly requestedSat: number | undefined;
  readonly receivedSat: number;
  readonly feeSat: number;
  readonly expiresAt: number | undefined;
  readonly completedAt: number | undefined;
  readonly createdAt: number;
};

export type ListIncomingParams = {
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  /** Include unpaid invoices. Off by default. */
  readonly includeUnpaid?: boolean | undefined;
  readonly externalId?: string | undefined;
};

/** One outgoing payment by its phoenixd payment ID. */
export type OutgoingRecord =
  | { readonly status: "none" }
  | {
      readonly status: "pending" | "failed" | "succeeded";
      readonly subType: string | undefined;
      readonly paymentHash: string | undefined;
      /** On-chain transaction, for splice-out, CPFP and other on-chain records. */
      readonly txId: string | undefined;
      /** Satoshis that left the wallet, fee included. */
      readonly sentSat: number;
      /** Routing fee (Lightning) or mining fee (on-chain), truncated. */
      readonly feeSat: number;
      readonly completedAt: number | undefined;
    };

/** An on-chain transaction that phoenixd published. */
export type OnChainResult =
  | { readonly status: "published"; readonly txId: string }
  /** `bump_fee` only: nothing to bump. */
  | { readonly status: "not_needed"; readonly reason: string };

/**
 * What phoenixd's own database says about paying one payment hash. It keeps
 * the best attempt: Succeeded over Pending over Failed.
 */
export type OutgoingStatus =
  | { readonly status: "none" }
  | { readonly status: "pending" }
  | { readonly status: "failed" }
  | {
      readonly status: "succeeded";
      /** Sats that left the wallet, routing fee included. */
      readonly sentSat: number;
      readonly routingFeeSat: number;
    };

/** What phoenixd's own database says about an invoice this node issued. */
export type IncomingStatus =
  /** No invoice with this hash on this node. This is not the same as unpaid. */
  | { readonly status: "unknown" }
  | { readonly status: "pending"; readonly expiresAt: number | undefined }
  /** Unpaid and past its expiry. */
  | { readonly status: "expired" }
  | {
      readonly status: "paid";
      readonly receivedSat: number;
      readonly completedAt: number | undefined;
    };

/**
 * A payment phoenixd has attempted, as the history endpoint reports it. A
 * narrowed view: the preimage and the invoice are deliberately not carried.
 */
export type OutgoingPayment = {
  readonly paymentId: string;
  /** `lightning`, `auto_liquidity`, `swap_out`... Absent on older rows. */
  readonly subType: string | undefined;
  readonly paymentHash: string | undefined;
  readonly isPaid: boolean;
  /** Satoshis that left the wallet, routing fee included. */
  readonly sentSat: number;
  readonly routingFeeSat: number;
  /** On-chain transaction of a splice-out, CPFP or liquidity purchase. */
  readonly txId: string | undefined;
  /** When the payment reached a final state; absent while pending. */
  readonly completedAt: number | undefined;
};

/**
 * A window of `GET /payments/outgoing`. `from` and `to` are milliseconds and
 * filter on `completedAt` - checked against the live node on 22.09.2026, where
 * a bound falling between a payment's `createdAt` and its `completedAt` kept
 * the payment.
 */
export type ListOutgoingParams = {
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  /** Include attempts that did not succeed. Off by default. */
  readonly includeUnsuccessful?: boolean | undefined;
};

export type CreateInvoiceParams = {
  amountSat?: number | undefined;
  /** Exactly one of `description` and `descriptionHash`. */
  description?: string | undefined;
  /** SHA-256 of the description, 64 hex characters (LNURL-pay). */
  descriptionHash?: string | undefined;
  expirySeconds?: number | undefined;
  externalId?: string | undefined;
};

export class PhoenixdError extends Error {
  readonly status: number;

  constructor(path: string, status: number, body: string) {
    super(`phoenixd ${path}: ${status.toString()} ${body}`);
    this.name = "PhoenixdError";
    this.status = status;
  }
}

/** Input that phoenixd would refuse, found before any request. */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

/** phoenixd refused an on-chain transaction. Nothing was published. */
export class OnChainRefusedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`phoenixd refused the on-chain transaction: ${reason}`);
    this.name = "OnChainRefusedError";
    this.reason = reason;
  }
}

/** A payment phoenixd accepted but the network refused. */
export class PaymentFailedError extends Error {
  readonly paymentHash: string | null;

  constructor(reason: string, paymentHash: string | null) {
    super(`phoenixd payinvoice failed: ${reason}`);
    this.name = "PaymentFailedError";
    this.paymentHash = paymentHash;
  }
}

/**
 * `payinvoice` was called, and whether the payment happened is not known: the
 * request timed out, the connection dropped, or the answer matched neither
 * the success nor the failure shape. Money may have left. Never treat this as
 * a failure.
 */
export class PaymentUnknownError extends Error {
  /** What the caller must check before any retry. */
  readonly reconcile: string;

  constructor(
    detail: string,
    options: { cause?: unknown; reconcile?: string } = {},
  ) {
    super(`phoenixd payment outcome unknown: ${detail}`, { cause: options.cause });
    this.name = "PaymentUnknownError";
    this.reconcile = options.reconcile ?? RECONCILE_BY_HASH;
  }
}

const MAX_DESCRIPTION = 128;
const TX_ID = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** phoenixd's refusal text, as one bounded line. */
const reasonText = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200) || "no reason given";

const RECONCILE_BY_HASH = "Check get_outgoing_by_hash before taking further action.";
const RECONCILE_BY_LIST = "The payment hash is not known before payment. Check list_outgoing with includeUnsuccessful before taking further action.";
const RECONCILE_ON_CHAIN = "Check list_outgoing with includeUnsuccessful for a new splice_out or splice_cpfp row before taking further action.";

/** Default ceiling for any phoenixd call. */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * `payinvoice` blocks until the payment resolves, which on a slow route takes
 * minutes. Its timeout is long, and running into it means "unknown".
 */
const PAY_TIMEOUT_MS = 5 * 60_000;

/** `lnurlauth` makes its own HTTP call to the service before answering. */
export const LNURL_AUTH_TIMEOUT_MS = 60_000;

export type PhoenixdTimeouts = {
  readonly defaultMs?: number;
  readonly payMs?: number;
  readonly lnurlAuthMs?: number;
};

const errorText = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }

  return typeof error === "string" ? error : "unknown error";
};

function asText(body: unknown): string {
  return typeof body === "string" ? body.trim() : JSON.stringify(body);
}

type RequestSpec = {
  method: "GET" | "POST";
  /** Return the body as text. `sendtoaddress` and `bumpfee` answer plain text. */
  raw?: boolean;
  body?: URLSearchParams;
  headers?: { [key: string]: string };
  timeoutMs: number;
};

export class PhoenixdClient {
  private readonly baseUrl: URL;

  private readonly authorization: string;

  private readonly timeouts: Required<PhoenixdTimeouts>;

  constructor(
    url: string,
    password: string,
    timeouts: PhoenixdTimeouts = {},
  ) {
    this.baseUrl = new URL(url.endsWith("/") ? url : `${url}/`);
    // phoenixd ignores the username and matches on the password alone.
    const credentials = Buffer.from(`:${password}`).toString("base64");

    this.authorization = `Basic ${credentials}`;
    this.timeouts = {
      defaultMs: timeouts.defaultMs ?? DEFAULT_TIMEOUT_MS,
      lnurlAuthMs: timeouts.lnurlAuthMs ?? LNURL_AUTH_TIMEOUT_MS,
      payMs: timeouts.payMs ?? PAY_TIMEOUT_MS,
    };
  }

  async getInfo(): Promise<NodeInfo> {
    return nodeInfoSchema.parse(await this.get("getinfo"));
  }

  async getBalance(): Promise<Balance> {
    return balanceSchema.parse(await this.get("getbalance"));
  }

  /**
   * Estimated cost of buying enough inbound liquidity to receive `amountSat`.
   *
   * Observed drift: a 100 000 sat deposit was quoted at ~17 000 both a minute
   * before and a minute after, and actually cost 24 439. The mining-fee half
   * tracks the fee market and is settled when the channel opens, not when the
   * estimate is taken. Never present this as a price.
   */
  async estimateLiquidityFees(amountSat: number): Promise<LiquidityFees> {
    const query = `estimateliquidityfees?amountSat=${amountSat.toString()}`;

    return liquidityFeesSchema.parse(await this.get(query));
  }

  /** A reusable BOLT12 offer. Static, never expires, amount optional. */
  async getOffer(): Promise<string> {
    return asText(await this.get("getoffer"));
  }

  /**
   * The node's Lightning address. phoenixd answers `must have one channel`
   * until the first channel exists, so this is absent on a fresh node.
   */
  async getLnAddress(): Promise<string | undefined> {
    const value = asText(await this.get("getlnaddress"));

    return value.includes("@") ? value : undefined;
  }

  /** Reads a bolt11 invoice without paying it. `amount` is in millisatoshi. */
  async decodeInvoice(invoice: string): Promise<DecodedInvoice> {
    const form = new URLSearchParams({ invoice });

    return decodedInvoiceSchema.parse(await this.post("decodeinvoice", form));
  }

  /** On-chain address; deposits to it are swapped into channel capacity. */
  async getSwapInAddress(): Promise<SwapInAddress> {
    return swapInAddressSchema.parse(await this.get("getswapinaddress"));
  }

  /**
   * Creates a bolt11 invoice so that someone can pay *us*. phoenixd needs
   * exactly one of `description` (at most 128 characters) and
   * `descriptionHash` (LNURL-pay).
   */
  async createInvoice(params: CreateInvoiceParams): Promise<GeneratedInvoice> {
    const { description, descriptionHash } = params;

    if ((description === undefined) === (descriptionHash === undefined)) {
      throw new InputError("Give exactly one of description and descriptionHash.");
    }

    if (description !== undefined && description.length > MAX_DESCRIPTION) {
      throw new InputError(`The description must have at most ${MAX_DESCRIPTION.toString()} characters.`);
    }

    if (descriptionHash !== undefined && !/^[0-9a-fA-F]{64}$/.test(descriptionHash)) {
      throw new InputError("descriptionHash must be 64 hex characters.");
    }

    const form = new URLSearchParams(
      description === undefined ? { descriptionHash: descriptionHash! } : { description },
    );

    if (params.amountSat !== undefined) {
      form.set("amountSat", params.amountSat.toString());
    }

    if (params.expirySeconds !== undefined) {
      form.set("expirySeconds", params.expirySeconds.toString());
    }

    if (params.externalId !== undefined) {
      form.set("externalId", params.externalId);
    }

    return generatedInvoiceSchema.parse(await this.post("createinvoice", form));
  }

  /**
   * A new BOLT12 offer. phoenixd needs a description when an amount is set.
   * Unlike `getOffer`, each call makes a different offer.
   */
  async createOffer(params: { amountSat?: number | undefined; description?: string | undefined }): Promise<string> {
    if (params.amountSat !== undefined && params.description === undefined) {
      throw new InputError("An offer with an amount needs a description.");
    }

    if (params.description !== undefined && params.description.length > MAX_DESCRIPTION) {
      throw new InputError(`The description must have at most ${MAX_DESCRIPTION.toString()} characters.`);
    }

    const form = new URLSearchParams();

    if (params.description !== undefined) {
      form.set("description", params.description);
    }

    if (params.amountSat !== undefined) {
      form.set("amountSat", params.amountSat.toString());
    }

    const offer = asText(await this.post("createoffer", form, this.timeouts.defaultMs, true));

    if (!/^lno1[0-9a-z]+$/.test(offer)) {
      throw new Error("createoffer: unexpected response");
    }

    return offer;
  }

  /** Reads a BOLT12 offer without paying it. `amount` is in millisatoshi. */
  async decodeOffer(offer: string): Promise<DecodedOffer> {
    return decodedOfferSchema.parse(await this.post("decodeoffer", new URLSearchParams({ offer })));
  }

  /**
   * Pays a bolt11 invoice.
   *
   * phoenixd answers 200 for both outcomes, so success is decided by the shape
   * of the body, not by the status code: a failure carries `reason`, a success
   * carries `paymentPreimage`.
   *
   * @throws {PaymentFailedError} only when phoenixd said the payment failed.
   * @throws {PaymentUnknownError} for everything else - timeout, dropped
   *   connection, HTTP error, unreadable body. Resolve it with
   *   {@link getOutgoingByHash}; never assume it failed.
   */
  async payInvoice(invoice: string, amountSat?: number): Promise<PaymentSent> {
    const form = new URLSearchParams({ invoice });

    if (amountSat !== undefined) {
      form.set("amountSat", amountSat.toString());
    }

    return await this.pay("payinvoice", form, RECONCILE_BY_HASH);
  }

  /**
   * Pays a BOLT12 offer. phoenixd fetches the invoice from the offer's node
   * first, so the payment hash is not known before the call. Same outcomes as
   * {@link payInvoice}.
   */
  async payOffer(offer: string, amountSat?: number, message?: string): Promise<PaymentSent> {
    const form = new URLSearchParams({ offer });

    if (amountSat !== undefined) {
      form.set("amountSat", amountSat.toString());
    }

    if (message !== undefined) {
      form.set("message", message);
    }

    return await this.pay("payoffer", form, RECONCILE_BY_LIST);
  }

  /**
   * Pays a Lightning address (`user@domain`, optional `₿` prefix). phoenixd
   * resolves it through BIP-353 DNS or LNURL-pay over HTTPS to the domain, then
   * pays. A resolution error is an HTTP error and is therefore also "unknown".
   */
  async payLightningAddress(address: string, amountSat: number, message?: string): Promise<PaymentSent> {
    const form = new URLSearchParams({ address, amountSat: amountSat.toString() });

    if (message !== undefined) {
      form.set("message", message);
    }

    return await this.pay("paylnaddress", form, RECONCILE_BY_LIST);
  }

  /**
   * Sends on-chain funds out of the channel (splice-out). phoenixd answers
   * plain text with HTTP 200: a transaction ID when the splice was published,
   * a reason otherwise.
   */
  async sendToAddress(address: string, amountSat: number, feerateSatByte: number): Promise<OnChainResult> {
    const text = await this.onChain("sendtoaddress", new URLSearchParams({
      address, amountSat: amountSat.toString(), feerateSatByte: feerateSatByte.toString(),
    }));

    if (TX_ID.test(text)) {
      return { status: "published", txId: text };
    }

    throw new OnChainRefusedError(reasonText(text));
  }

  /** Raises the fee rate of unconfirmed channel transactions with CPFP. */
  async bumpFee(feerateSatByte: number): Promise<OnChainResult> {
    const text = await this.onChain("bumpfee", new URLSearchParams({ feerateSatByte: feerateSatByte.toString() }));

    if (TX_ID.test(text)) {
      return { status: "published", txId: text };
    }

    if (text === "either the tx is already confirmed or has a higher feerate") {
      return { reason: text, status: "not_needed" };
    }

    throw new OnChainRefusedError(reasonText(text));
  }

  private async pay(path: string, form: URLSearchParams, reconcile: string): Promise<PaymentSent> {
    let body: unknown;

    try {
      body = await this.post(path, form, this.timeouts.payMs);
    } catch (error) {
      throw new PaymentUnknownError(errorText(error), { cause: error, reconcile });
    }

    const sent = paymentSentSchema.safeParse(body);

    if (sent.success) {
      return sent.data;
    }

    const failure = paymentFailedSchema.safeParse(body);

    if (failure.success) {
      throw new PaymentFailedError(
        failure.data.reason,
        failure.data.paymentHash ?? null,
      );
    }

    throw new PaymentUnknownError(
      `unrecognised response ${asText(body).slice(0, 200)}`,
      { reconcile },
    );
  }

  private async onChain(path: string, form: URLSearchParams): Promise<string> {
    try {
      return (await this.post(path, form, this.timeouts.payMs, true) as string).trim();
    } catch (error) {
      throw new PaymentUnknownError(errorText(error), { cause: error, reconcile: RECONCILE_ON_CHAIN });
    }
  }

  /**
   * phoenixd's record of paying `paymentHash`. The preimage is deliberately
   * not returned.
   *
   * "Never tried" arrives as **HTTP 404** from the running phoenixd 0.9.1,
   * even though its source reads `respond(HttpStatusCode.NoContent)`. Measured
   * on the live node on 21.09.2026. Both are read as `none`. Getting this wrong
   * is not cosmetic: the pre-payment lookup would report every unpaid invoice
   * as unreadable, and commit would refuse to pay anything at all.
   */
  async getOutgoingByHash(paymentHash: string): Promise<OutgoingStatus> {
    if (!/^[0-9a-fA-F]{64}$/.test(paymentHash)) {
      throw new Error("getOutgoingByHash: not a 32-byte hex payment hash");
    }

    let body: unknown;

    try {
      body = await this.get(`payments/outgoingbyhash/${paymentHash}`);
    } catch (error) {
      if (error instanceof PhoenixdError && error.status === 404) {
        return { status: "none" };
      }

      throw error;
    }

    if (body === null) {
      return { status: "none" };
    }

    const payment = outgoingPaymentSchema.parse(body);

    if (payment.isPaid) {
      // Truncated, as phoenixd itself reports `routingFeeSat` from payinvoice:
      // 4040 msat is 4, so a 10 sat invoice splits 10 + 4 = `sent` 14, not
      // 9 + 5. The total debit is reported as `sent` either way.
      const routingFeeSat = Math.floor(payment.fees / 1000);

      return { routingFeeSat, sentSat: payment.sent, status: "succeeded" };
    }

    return payment.completedAt === null || payment.completedAt === undefined
      ? { status: "pending" }
      : { status: "failed" };
  }

  /** Whether an invoice this node issued was paid. The preimage is not returned. */
  async getIncomingByHash(paymentHash: string): Promise<IncomingStatus> {
    if (!/^[0-9a-fA-F]{64}$/.test(paymentHash)) {
      throw new Error("getIncomingByHash: not a 32-byte hex payment hash");
    }

    let body: unknown;

    try {
      body = await this.get(`payments/incoming/${paymentHash}`);
    } catch (error) {
      if (error instanceof PhoenixdError && error.status === 404) {
        return { status: "unknown" };
      }

      throw error;
    }

    if (body === null) {
      return { status: "unknown" };
    }

    const payment = incomingPaymentSchema.parse(body);

    if (payment.isPaid) {
      return {
        completedAt: payment.completedAt ?? undefined,
        receivedSat: payment.receivedSat,
        status: "paid",
      };
    }

    return payment.isExpired === true
      ? { status: "expired" }
      : { expiresAt: payment.expiresAt ?? undefined, status: "pending" };
  }

  /**
   * One outgoing payment by the `paymentId` that a payment returned, or by the
   * ID in a `list_outgoing` row. Lightning and on-chain records.
   */
  async getOutgoingById(paymentId: string): Promise<OutgoingRecord> {
    if (!UUID.test(paymentId)) {
      throw new Error("getOutgoingById: not a payment UUID");
    }

    let body: unknown;

    try {
      body = await this.get(`payments/outgoing/${paymentId}`);
    } catch (error) {
      if (error instanceof PhoenixdError && error.status === 404) {
        return { status: "none" };
      }

      throw error;
    }

    if (body === null) {
      return { status: "none" };
    }

    const row = outgoingByIdSchema.parse(body);
    const status = row.isPaid
      ? "succeeded"
      : row.completedAt === null || row.completedAt === undefined ? "pending" : "failed";

    return {
      completedAt: row.completedAt ?? undefined,
      feeSat: Math.floor(row.fees / 1000),
      paymentHash: row.paymentHash ?? undefined,
      sentSat: row.sent,
      status,
      subType: row.subType ?? undefined,
      txId: row.txId ?? undefined,
    };
  }

  /** One page of incoming payments, with preimages and invoices removed. */
  async listIncoming(params: ListIncomingParams = {}): Promise<IncomingPayment[]> {
    const query = new URLSearchParams({ all: String(params.includeUnpaid ?? false) });

    for (const [key, value] of [
      ["from", params.from],
      ["to", params.to],
      ["limit", params.limit],
      ["offset", params.offset],
    ] as const) {
      if (value !== undefined) {
        query.set(key, Math.floor(value).toString());
      }
    }

    if (params.externalId !== undefined) {
      query.set("externalId", params.externalId);
    }

    const body = await this.get(`payments/incoming?${query.toString()}`);
    const rows = z.array(incomingPaymentRowSchema).parse(body === null ? [] : body);

    return rows.map((row) => ({
      completedAt: row.completedAt ?? undefined,
      createdAt: row.createdAt,
      description: row.description ?? undefined,
      expiresAt: row.expiresAt ?? undefined,
      externalId: row.externalId ?? undefined,
      feeSat: Math.floor(row.fees / 1000),
      isExpired: row.isExpired ?? false,
      isPaid: row.isPaid,
      payerNote: row.payerNote ?? undefined,
      paymentHash: row.paymentHash,
      receivedSat: row.receivedSat,
      requestedSat: row.requestedSat ?? undefined,
      subType: row.subType ?? undefined,
    }));
  }

  /** One page of outgoing payments, with preimages and invoices removed. */
  async listOutgoing(
    params: ListOutgoingParams = {},
  ): Promise<OutgoingPayment[]> {
    const query = new URLSearchParams({
      all: String(params.includeUnsuccessful ?? false),
    });

    for (const [key, value] of [
      ["from", params.from],
      ["to", params.to],
      ["limit", params.limit],
      ["offset", params.offset],
    ] as const) {
      if (value !== undefined) {
        query.set(key, Math.floor(value).toString());
      }
    }

    const body = await this.get(`payments/outgoing?${query.toString()}`);
    const rows = z
      .array(outgoingPaymentRowSchema)
      .parse(body === null ? [] : body);

    return rows.map((row) => ({
      completedAt: row.completedAt ?? undefined,
      isPaid: row.isPaid,
      paymentHash: row.paymentHash ?? undefined,
      paymentId: row.paymentId,
      // Truncated, exactly as `getOutgoingByHash` does it: 4040 msat is the
      // 4 sat phoenixd itself reports, and `sent` is the total either way.
      routingFeeSat: Math.floor(row.fees / 1000),
      sentSat: row.sent,
      subType: row.subType ?? undefined,
      txId: row.txId ?? undefined,
    }));
  }

  /** Sign an LNURL-auth challenge and post the signature to its callback. */
  async lnurlAuth(lnurl: string): Promise<void> {
    await this.post(
      "lnurlauth",
      new URLSearchParams({ lnurl }),
      this.timeouts.lnurlAuthMs,
    );
  }

  private async get(path: string): Promise<unknown> {
    return await this.request(path, {
      method: "GET",
      timeoutMs: this.timeouts.defaultMs,
    });
  }

  private async post(
    path: string,
    form: URLSearchParams,
    timeoutMs = this.timeouts.defaultMs,
    raw = false,
  ): Promise<unknown> {
    return await this.request(path, {
      method: "POST",
      body: form,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      timeoutMs,
      raw,
    });
  }

  private async request(path: string, init: RequestSpec): Promise<unknown> {
    return await this.send(path, init);
  }

  private async send(path: string, init: RequestSpec): Promise<unknown> {
    const request: RequestInit = {
      method: init.method,
      redirect: "error",
      headers: { ...init.headers, authorization: this.authorization },
      signal: AbortSignal.timeout(init.timeoutMs),
    };

    // `exactOptionalPropertyTypes` forbids assigning an explicit `undefined`,
    // so an absent body must stay absent rather than be set to undefined.
    if (init.body !== undefined) {
      request.body = init.body;
    }

    const res = await fetch(new URL(path, this.baseUrl), request);
    const text = await res.text();

    // 204: e.g. `outgoingbyhash` for a hash phoenixd never paid.
    if (res.status === 204) {
      return null;
    }

    if (!res.ok) {
      throw new PhoenixdError(path, res.status, text);
    }

    if (init.raw === true) {
      return text;
    }

    if (text.length === 0) {
      return null;
    }

    try {
      return JSON.parse(text) as unknown;
    } catch {
      // `lnurlauth` answers with a bare string rather than a JSON document.
      return text;
    }
  }
}
