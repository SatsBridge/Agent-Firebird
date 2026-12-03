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

export type Balance = z.infer<typeof balanceSchema>;
export type Channel = z.infer<typeof channelSchema>;
export type NodeInfo = z.infer<typeof nodeInfoSchema>;
export type SwapInAddress = z.infer<typeof swapInAddressSchema>;
export type LiquidityFees = z.infer<typeof liquidityFeesSchema>;
export type GeneratedInvoice = z.infer<typeof generatedInvoiceSchema>;
export type PaymentSent = z.infer<typeof paymentSentSchema>;
export type DecodedInvoice = z.infer<typeof decodedInvoiceSchema>;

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
  description: string;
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
  constructor(detail: string, options?: { cause?: unknown }) {
    super(`phoenixd payinvoice outcome unknown: ${detail}`, options);
    this.name = "PaymentUnknownError";
  }
}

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
   * Creates a bolt11 invoice so that someone can pay *us*. The returned invoice can be paid by another wallet.
   */
  async createInvoice(params: CreateInvoiceParams): Promise<GeneratedInvoice> {
    const form = new URLSearchParams({ description: params.description });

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

    let body: unknown;

    try {
      body = await this.post("payinvoice", form, this.timeouts.payMs);
    } catch (error) {
      throw new PaymentUnknownError(errorText(error), { cause: error });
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
    );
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
  ): Promise<unknown> {
    return await this.request(path, {
      method: "POST",
      body: form,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      timeoutMs,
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
