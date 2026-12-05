import { access, appendFile, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { bech32 } from "bech32";
import { formatUnits, getAddress, isAddress, type Address } from "viem";
import { sepolia } from "viem/chains";
import { PhoenixdClient, PaymentFailedError } from "../phoenixd/client.js";
import { loadPolicy } from "../policy/engine.js";
import { policyPaths } from "../policy/paths.js";
import { loadTokens, tokensPath, type Token } from "../tokens.js";
import { ChainVerifier, type ChainBalances, type Holding, type Holdings, type ReportedReceipt, type SafeCheck } from "./chain.js";
import { ownUrl, serviceUrl, VaultError } from "./lnurl.js";
import { VAULT_INSTANCES, VaultSession, type Snapshot, type VaultInstance } from "./session.js";
import { planSwap, quoteSwaps, type Swap, type SwapPlan, type SwapRequest } from "./swap.js";
import { address, hash, prepareSchema, refuseSelfCall, same, uint, validatePrepared, wireCall, type Prepared, type WireCall } from "./security.js";

export type VaultOptions = {
  base: string;
  instance?: VaultInstance;
  rpc: string;
  dataDir: string;
  expectedSafe?: string;
  maxFeeSat: number;
  timeoutMs?: number;
  loginTimeoutMs?: number;
  chainTimeoutMs?: number;
  receiptsTimeoutMs?: number;
  tokensFile?: string;
  /** Asset keys of the policy: its tokens are read too. */
  policyAssets?: () => Promise<readonly string[]>;
};
type Batch = {
  response: Prepared; session: Snapshot; calls: WireCall[]; paymentHash: string;
  feeSat: number; preparedAt: number; expiresAt: number; attempted: boolean; paid: boolean;
  signature?: "requested" | "done";
  /** Only this owner commits the batch, and only once. */
  owner?: Owner | undefined; used?: boolean;
  inFlight?: Promise<unknown> | undefined;
};
export type Owner = "executor" | "strategy";
export type CommitGate = {
  decisionId?: string; authorize?: () => Promise<void>; owner?: Owner;
  /** Throws if this process may no longer pay. Asked right before the payment. */
  owned?: () => Promise<void>;
  /** Last step before a payment. If it fails, nothing is paid. */
  beforePayment?: () => Promise<void>;
};
const OWNED = "This operation belongs to the executor or the strategy: only its owner commits it, and only once. A batch by hand is not committed by them.";
const COMPLETED = "Operation already completed; it is not signed or paid again. Check get_receipts for the userOpHash from the prepare response, and audit.jsonl; neither is guaranteed to hold the receipt.";
const receiptSchema = z.object({ receiptType: z.literal("userOp"), receipt: z.object({
  userOpHash: hash, success: z.boolean(), actualGasUsed: uint, actualGasCost: uint,
  receipt: z.object({ transactionHash: hash, blockNumber: uint }),
}) });

const DROPPED = "Operation expired unpaid and the backend has dropped it; it is not signed or paid again. Prepare a new one.";
// The backend forgets an unpaid operation after 31 minutes; the signature itself never expires.
const UNPAID_LIFETIME_MS = 35 * 60_000;
const NOT_SYNCED = "Helios and the vault backend disagree on whether the Safe is deployed (deployment_mismatch); retry in about one minute.";
const STALE_BATCH = "The Safe is deployed now, so this batch is stale (deployment_mismatch); prepare a new batch.";
const ALREADY_DEPLOYED = "The Safe is already deployed; nothing was signed or paid.";
/** The only call of a deployment: it moves nothing, and the operation carries the factory. */
export const DEPLOY_CALL: WireCall = { to: "0x0000000000000000000000000000000000000000", value: "0", data: "0x" };
// An operation carries factory data exactly while the Safe has no code, give or take Helios lag.
function requireDeployment({ deployed }: SafeCheck, factory: boolean, behind: string): void {
  if (!deployed && !factory) throw new VaultError(NOT_SYNCED);
  if (deployed && factory) throw new VaultError(behind);
}
function replayWarning({ signature, paid }: Batch): string {
  if (!signature) return "";
  const lead = signature === "done" ? " The" : " A signature was requested: if it reached the backend, the";
  const expiry = paid ? "" : " The backend drops it about 31 minutes after prepare while the fee is unpaid.";
  return `${lead} signed operation can still execute; preparing the same transfer again risks executing it twice.${expiry}`;
}

// Phoenixd reports the invoice lifetime, so compute the absolute deadline from BOLT11.
export function invoiceDeadline(invoice: string): number {
  const { prefix, words } = bech32.decode(invoice, 16384);
  if (!/^lntb[0-9]*[munp]?$/.test(prefix) || words.length < 111) throw new VaultError("Invalid testnet fee invoice.");
  const number = (values: number[]) => values.reduce((value, word) => value * 32 + word, 0);
  const timestamp = number(words.slice(0, 7));
  let expiry = 3600;
  let found = false;
  let offset = 7;
  const end = words.length - 104;
  while (offset < end) {
    if (offset + 3 > end) throw new VaultError("Truncated fee invoice.");
    const tag = words[offset]!;
    const length = number(words.slice(offset + 1, offset + 3));
    offset += 3;
    if (offset + length > end) throw new VaultError("Truncated fee invoice.");
    if (tag === 6) {
      if (found || length === 0 || length > 10) throw new VaultError("Invalid fee invoice expiry.");
      expiry = number(words.slice(offset, offset + length));
      found = true;
    }
    offset += length;
  }
  const deadline = (timestamp + expiry) * 1000;
  if (!Number.isSafeInteger(deadline) || timestamp * 1000 > Date.now() + 60_000 || deadline <= Date.now() + 5000) throw new VaultError("Fee invoice expired or has an invalid timestamp.");
  return deadline;
}

// symbol and listed come from the registry only; a listed token must agree on decimals.
function tokenRow(token: Address, listed: Token | undefined, { balance, decimals }: Holding) {
  const head = { address: token, listed: !!listed, ...(listed ? { symbol: listed.symbol, decimals: listed.decimals } : {}) };
  if (balance === undefined) return { ...head, error: "balance_unavailable" };
  const amount = { balance: String(balance) };
  if (listed) {
    if (decimals !== listed.decimals) return { ...head, ...amount, error: decimals === undefined ? "decimals_unavailable" : "decimals_mismatch" };
    return { ...head, ...amount, formatted: formatUnits(balance, decimals) };
  }
  if (decimals === undefined || decimals > 77) return { ...head, ...amount };
  return { ...head, decimals, ...amount, formatted: formatUnits(balance, decimals) };
}

export class VaultClient {
  readonly session: VaultSession;
  private readonly chain: ChainVerifier;
  // shortcut: batches and commit locks are per process; add durable recovery for unattended restarts.
  private readonly batches = new Map<string, Batch>();
  private readonly completed = new Set<string>();
  private readonly dropped = new Set<string>();
  private deployKey: string | undefined;
  private deploying: Promise<string> | undefined;
  constructor(private readonly phoenixd: PhoenixdClient, private readonly options: VaultOptions) {
    serviceUrl(options.base);
    serviceUrl(options.rpc);
    if (options.expectedSafe) address.parse(options.expectedSafe);
    if (!VAULT_INSTANCES.includes(this.instance)) throw new VaultError("Unsupported vault instance.");
    if (!Number.isSafeInteger(options.maxFeeSat) || options.maxFeeSat <= 0 || options.maxFeeSat > Math.floor(Number.MAX_SAFE_INTEGER / 1000)) throw new VaultError("Invalid vault fee ceiling.");
    this.chain = new ChainVerifier(options.rpc, {
      ...(options.chainTimeoutMs === undefined ? {} : { checkMs: options.chainTimeoutMs }),
      ...(options.receiptsTimeoutMs === undefined ? {} : { receiptsMs: options.receiptsTimeoutMs }),
    });
    this.session = new VaultSession({ base: options.base, instance: this.instance,
      sign: lnurl => phoenixd.lnurlAuth(lnurl), audit: event => this.audit(event),
      pin: (safe, ownerKey) => this.pin(safe, ownerKey),
      ...(options.loginTimeoutMs === undefined ? {} : { timeoutMs: options.loginTimeoutMs }),
    });
  }
  private get instance(): VaultInstance { return this.options.instance ?? "sepolia"; }
  close(): void { this.session.close(); }
  /** For shutdown: closes, and no later work logs in again. */
  end(): void { this.session.end(); }
  private async audit(event: Record<string, unknown>): Promise<void> {
    await mkdir(this.options.dataDir, { recursive: true, mode: 0o700 });
    await appendFile(`${this.options.dataDir}/audit.jsonl`, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, { mode: 0o600, flush: true });
  }
  private async outcome(event: Record<string, unknown>): Promise<void> {
    await this.audit(event).catch(() => console.error("Vault audit outcome could not be written. Reconcile payment and receipts."));
  }
  private async pin(safe: string, ownerKey: string): Promise<void> {
    if (this.options.expectedSafe) {
      if (!same(safe, this.options.expectedSafe)) throw new VaultError("Configured Safe address mismatch.");
      return;
    }
    const file = `${this.options.dataDir}/safe.json`;
    const observation = { origin: new URL(this.options.base).origin, instance: this.instance, chainId: 11155111, safe, ownerKey };
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const absent = await access(file).then(() => false, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return true;
    });
    if (absent) {
      // Audit first, so that no new pin exists without an entry.
      await this.audit({ type: "pin.intent", ...observation });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(observation), { mode: 0o600, flag: "wx", flush: true });
        try { await link(temporary, file); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      } finally { await rm(temporary, { force: true }); }
    }
    // Pins written before the instance setting existed were for `testnet`.
    const pinned = z.object({ origin: z.string(), instance: z.string().default("testnet"), chainId: z.literal(11155111), safe: address, ownerKey: z.string() }).parse(JSON.parse(await readFile(file, "utf8")));
    if (pinned.origin !== observation.origin || pinned.instance !== observation.instance || !same(pinned.safe, safe) || !same(pinned.ownerKey, ownerKey)) throw new VaultError("Stored Safe or owner pin mismatch.");
  }
  private async request(url: string, init: RequestInit = {}): Promise<unknown> {
    ownUrl(url, this.options.base);
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
      headers: { ...init.headers, ...(this.session.token ? { authorization: `Bearer ${this.session.token}` } : {}) } });
    if ([401, 422].includes(response.status)) this.session.close();
    if (!response.ok) { await response.body?.cancel(); throw new VaultError("Vault HTTP request failed."); }
    // Bound a hostile response even if Content-Length is absent or dishonest.
    let body = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    if (!response.body) throw new VaultError("Empty vault response.");
    for await (const chunk of response.body) {
      body += decoder.decode(chunk, { stream: true });
      if (body.length > 1_048_576) throw new VaultError("Vault response too large.");
    }
    body += decoder.decode();
    return JSON.parse(body) as unknown;
  }
  // The only source of `deployed`: the session keeps the last value that Helios showed.
  private async readSafe(session: Snapshot): Promise<SafeCheck> {
    const check = await this.chain.safeState(address.parse(session.address), session.safe.owners.map(owner => owner.address));
    const current = this.session.current;
    if (current && same(current.address, session.address)) current.deployed = check.deployed;
    return check;
  }
  private async requireSafe(session: Snapshot): Promise<SafeCheck> {
    const check = await this.readSafe(session);
    if (check.mismatch) throw new VaultError(`The Safe on chain is not the expected one (safe_state_mismatch: ${check.mismatch}); nothing was signed or paid.`);
    return check;
  }
  async status() {
    const session = await this.session.login();
    const check = await this.readSafe(session).catch(() => undefined);
    return { address: session.address, chainId: 11155111, deployed: check?.deployed ?? null,
      safeState: !check ? "unavailable" : check.mismatch ? `mismatch: ${check.mismatch}` : "ok" };
  }
  /** For the policy: nothing is logged in or signed for it. */
  async balances(safe: string, tokens: readonly string[]): Promise<ChainBalances | undefined> {
    return this.chain.balances(address.parse(safe), tokens.map(token => address.parse(token)));
  }
  planSwap(request: SwapRequest, slippageBps: number): Promise<SwapPlan> {
    return planSwap(this.chain, request, slippageBps);
  }
  /** For the policy, like balances. */
  quotes(swaps: readonly Swap[]) {
    return quoteSwaps(this.chain, swaps);
  }
  /** For the strategy report, like balances. */
  holdingsOf(safe: string, tokens: readonly string[]): Promise<Holdings> {
    return this.chain.holdings(address.parse(safe), tokens.map(token => address.parse(token)));
  }
  async prepareSwap({ calls, expectedOut, minimumOut, feeTier, deadline, quoteBlock }: SwapPlan, owner?: Owner) {
    return { ...await this.prepare(calls, owner), expectedOut, minimumOut, feeTier, deadline: new Date(deadline * 1000).toISOString(), quoteBlock };
  }
  async balance(requested: readonly string[] = []) {
    const session = await this.session.login();
    const registry = await loadTokens(this.options.tokensFile ?? tokensPath(process.env));
    const assets = await this.options.policyAssets?.().catch(() => []) ?? [];
    const listed = new Map(registry?.map(token => [token.address.toLowerCase(), token]));
    const wanted = [...listed.keys(), ...assets.filter(item => isAddress(item, { strict: false })), ...requested];
    const tokens = [...new Set(wanted.map(item => item.toLowerCase()))].map(item => getAddress(item));
    const read = await this.chain.holdings(address.parse(session.address), tokens);
    return { address: session.address, chainId: sepolia.id, block: read.block, blockTime: read.time,
      balanceWei: String(read.native), registry: registry ? "ok" : "unreadable",
      tokens: tokens.map((token, index) => tokenRow(token, listed.get(token.toLowerCase()), read.tokens[index]!)) };
  }
  private requireCapacity(): void {
    if (this.batches.size >= 128) throw new VaultError("Prepared batch capacity reached. Reconcile outstanding operations or restart after review.");
  }
  private async dropIfDead(key: string, batch: Batch): Promise<void> {
    const status = await this.phoenixd.getOutgoingByHash(batch.paymentHash).catch(() => undefined);
    if (!status || batch.inFlight || this.batches.get(key) !== batch) return;
    if (status.status === "succeeded") batch.paid = true;
    else if (status.status === "failed" || (status.status === "none" && !batch.attempted)) {
      this.dropped.add(key);
      this.batches.delete(key);
    }
  }
  async prepare(calls: WireCall[], owner?: Owner) {
    const checked = z.array(wireCall).min(1).max(20).parse(calls);
    // Bound retained state without ever evicting an attempted payment.
    for (const [key, batch] of this.batches) {
      if (batch.inFlight) continue;
      if (!batch.signature) {
        if (batch.expiresAt < Date.now()) this.batches.delete(key);
      } else if (!batch.paid && Date.now() - batch.preparedAt >= UNPAID_LIFETIME_MS) await this.dropIfDead(key, batch);
    }
    this.requireCapacity();
    const session = await this.session.login();
    refuseSelfCall(checked, session.address);
    const check = await this.requireSafe(session);
    const response = prepareSchema.parse(await this.request(session.prepareUrl, {
      method: "POST", body: new URLSearchParams({ calls: JSON.stringify(checked) }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }));
    validatePrepared(response, session.safe, session.address, checked, this.options.base);
    requireDeployment(check, Boolean(response.userOp.factory), NOT_SYNCED);
    const [invoice, node] = await Promise.all([this.phoenixd.decodeInvoice(response.feeInvoiceLn), this.phoenixd.getInfo()]);
    if (node.chain !== "testnet3" || invoice.chain !== node.chain || !Number.isSafeInteger(invoice.amount) || invoice.amount! <= 0
      || invoice.amount! % 1000 !== 0 || invoice.amount! > this.options.maxFeeSat * 1000 || response.serviceFeeMsat > invoice.amount!
      || !same(invoice.description ?? "", `service fee for ${response.userOpHash}`)
      || !/^[0-9a-f]{64}$/i.test(invoice.paymentHash)) throw new VaultError("Fee invoice chain, amount, description or hash rejected.");
    if (invoice.expirySeconds !== undefined && invoice.expirySeconds !== null
      && (!Number.isSafeInteger(invoice.expirySeconds) || invoice.expirySeconds <= 0)) throw new VaultError("Fee invoice expired.");
    const key = response.accAbstOpK1.replace(/^0x/, "").toLowerCase();
    if (this.completed.has(key)) throw new VaultError(COMPLETED);
    if (this.dropped.has(key)) throw new VaultError(DROPPED);
    if (this.batches.has(key)) throw new VaultError("Operation already prepared. Use its existing commit identifier.");
    const expiresAt = Math.min(invoiceDeadline(response.feeInvoiceLn), Date.now() + 300_000) - 5000;
    const batch: Batch = { response, session, calls: checked, paymentHash: invoice.paymentHash,
      preparedAt: Date.now(), expiresAt, feeSat: Math.ceil(invoice.amount! / 1000), attempted: false, paid: false, owner };
    this.requireCapacity();
    this.batches.set(key, batch);
    this.session.token = response.authToken;
    return { accAbstOpK1: key, userOpHash: response.userOpHash, address: session.address, calls: checked,
      feeSat: batch.feeSat, expiresAt: new Date(expiresAt).toISOString(),
      next: "Call commit with accAbstOpK1 to sign and pay. Routing fees are additional; an EVM revert still spends the fee." };
  }
  /**
   * The operation of deploy_vault. An open one is used again, so that a retry
   * after an unknown outcome reconciles it and prepares no second deployment.
   * Concurrent calls share one prepare.
   */
  prepareDeploy(): Promise<string> {
    this.deploying ??= this.openDeploy().finally(() => { this.deploying = undefined; });
    return this.deploying;
  }
  private async openDeploy(): Promise<string> {
    const open = this.deployKey ? this.batches.get(this.deployKey) : undefined;
    if (open && (open.paid || open.attempted || open.inFlight || Date.now() < open.expiresAt)) return this.deployKey!;
    const { accAbstOpK1: key } = await this.prepare([DEPLOY_CALL]);
    // prepare checked the factory against the code on chain.
    if (!this.batches.get(key)!.response.userOp.factory) {
      this.batches.delete(key);
      throw new VaultError(ALREADY_DEPLOYED);
    }
    this.deployKey = key;
    return key;
  }
  async deploy(k1: string, waitMs = 30_000, gate: CommitGate = {}): Promise<unknown> {
    const { batch } = this.find(k1);
    if (!same(k1, this.deployKey ?? "")) throw new VaultError("Not a deployment.");
    const result = await this.commit(k1, waitMs, gate) as { status?: string };
    if (result.status !== "committed") return result;
    // Helios can lag the receipt by about a minute.
    const check = await this.readSafe(batch.session).catch(() => undefined);
    return { ...result, address: batch.session.address, deployed: check?.deployed ?? null };
  }
  /** Newest first. Rows are chosen before the check, so an old one can be asked for by hash. */
  async receipts({ userOpHash, limit = 20 }: { userOpHash?: string | undefined; limit?: number | undefined } = {}) {
    const { address: safe } = await this.session.login();
    const rows = (await this.backendReceipts()).filter(row => !userOpHash || same(row.userOpHash, userOpHash))
      .sort((a, b) => Number(BigInt(b.blockNumber) - BigInt(a.blockNumber)));
    return { receipts: await this.verified(safe, rows.slice(0, limit)), omitted: Math.max(rows.length - limit, 0) };
  }
  /** Helios lags the backend by up to a minute. Only the read is repeated, until `deadline`. */
  private async confirmed(safe: string, receipt: ReportedReceipt, deadline: number) {
    let checked = (await this.verified(safe, [receipt]))[0]!;
    while (checked.verified !== true && checked.verified !== "out_of_window" && !checked.mismatch) {
      await delay(Math.max(Math.min(1000, deadline - Date.now()), 0));
      if (Date.now() >= deadline) break;
      const next = (await this.verified(safe, [receipt], deadline - Date.now()))[0]!;
      // A read that the deadline cut short says less than the one before it.
      if (next.verified !== false || next.mismatch) checked = next;
    }
    return checked;
  }
  private async verified(safe: string, rows: ReportedReceipt[], budgetMs?: number) {
    const results = await this.chain.verifyReceipts(safe, rows, budgetMs);
    return Promise.all(rows.map(async (row, index) => {
      const result = results[index]!;
      if (!result.mismatch) return { ...row, ...result };
      await this.outcome({ type: "receipt_mismatch", userOpHash: row.userOpHash, transactionHash: row.transactionHash, mismatch: result.mismatch });
      return { ...row, ...result, error: `receipt_mismatch: ${result.mismatch}. The backend report does not agree with the chain.` };
    }));
  }
  private async backendReceipts(): Promise<ReportedReceipt[]> {
    const session = await this.session.login();
    const url = new URL(session.receiptsUrl);
    url.searchParams.set("rescan", "no");
    const response = z.object({ receiptsWithEventLog: z.array(z.unknown()), authToken: z.string().min(1).max(16384) }).parse(await this.request(url.href));
    this.session.token = response.authToken;
    return response.receiptsWithEventLog.flatMap(raw => {
      const parsed = receiptSchema.safeParse(raw);
      if (!parsed.success) {
        // An unreadable UserOperation must never be reported as simply absent.
        if (typeof raw === "object" && raw !== null && "receiptType" in raw && raw.receiptType === "userOp") throw new VaultError("Unreadable vault receipt.");
        return [];
      }
      const receipt = parsed.data.receipt;
      return [{ userOpHash: receipt.userOpHash, success: receipt.success, actualGasUsed: receipt.actualGasUsed.toString(),
        actualGasCostWei: receipt.actualGasCost.toString(), transactionHash: receipt.receipt.transactionHash, blockNumber: receipt.receipt.blockNumber.toString() }];
    });
  }
  private find(k1: string): { key: string; batch: Batch } {
    const key = k1.replace(/^0x/, "").toLowerCase();
    if (this.completed.has(key)) throw new VaultError(COMPLETED);
    if (this.dropped.has(key)) throw new VaultError(DROPPED);
    const batch = this.batches.get(key);
    if (!batch) throw new VaultError("Unknown prepared operation. After a restart, reconcile audit.jsonl, get_outgoing_by_hash and get_receipts before preparing again.");
    return { key, batch };
  }
  /** Throws if the batch is not for this caller. An unknown one is refused later. */
  requireOwner(k1: string, owner?: Owner): void {
    const batch = this.batches.get(k1.replace(/^0x/, "").toLowerCase());
    if (batch && batch.owner !== owner) throw new VaultError(OWNED);
  }
  peek(k1: string) {
    const { feeSat, paymentHash, paid, attempted, signature, response, session, calls } = this.find(k1).batch;
    const op = response.userOp;
    return { feeSat, paymentHash, paid, attempted, signed: signature !== undefined,
      safe: session.address, userOpHash: response.userOpHash, calls,
      gas: {
        call_gas_limit: String(op.callGasLimit), verification_gas_limit: String(op.verificationGasLimit),
        pre_verification_gas: String(op.preVerificationGas), max_fee_per_gas: String(op.maxFeePerGas),
        max_priority_fee_per_gas: String(op.maxPriorityFeePerGas),
        paymaster_verification_gas_limit: String(op.paymasterVerificationGasLimit),
        paymaster_post_op_gas_limit: String(op.paymasterPostOpGasLimit),
      } };
  }
  async commit(k1: string, waitMs = 30_000, gate: CommitGate = {}): Promise<unknown> {
    const { key, batch } = this.find(k1);
    this.requireOwner(k1, gate.owner);
    if (batch.owner) {
      if (batch.used) throw new VaultError(OWNED);
      batch.used = true;
    }
    batch.inFlight ??= this.runCommit(key, batch, waitMs, gate).catch((error: unknown) => {
      if (!batch.signature) throw error;
      const reason = error instanceof VaultError ? error.message : "Commit failed. Reconcile before preparing again.";
      throw new VaultError(`${reason}${replayWarning(batch)}`);
    }).finally(() => { batch.inFlight = undefined; });
    return batch.inFlight;
  }
  private async runCommit(key: string, batch: Batch, waitMs: number, { decisionId, authorize, owned, beforePayment }: CommitGate): Promise<unknown> {
    const { response } = batch;
    validatePrepared(response, batch.session.safe, batch.session.address, batch.calls, this.options.base);
    const base = { accAbstOpK1: response.accAbstOpK1, userOpHash: response.userOpHash, paymentHash: batch.paymentHash };
    const traced = { ...base, ...(decisionId ? { decision_id: decisionId } : {}) };
    if (!batch.paid) {
      const status = await this.phoenixd.getOutgoingByHash(batch.paymentHash);
      if (status.status === "succeeded") batch.paid = true;
      else if (status.status === "pending" || (batch.attempted && status.status === "none")) {
        return { ...base, status: "payment_unknown", next: `Reconcile get_outgoing_by_hash; no new payment was sent.${replayWarning(batch)}` };
      } else {
        const requireFresh = () => {
          if (Date.now() >= batch.expiresAt) throw new VaultError("Prepared operation expired. Reconcile before preparing again.");
        };
        requireFresh();
        const check = await this.requireSafe(batch.session);
        requireDeployment(check, Boolean(response.userOp.factory), STALE_BATCH);
        // The reads take time.
        requireFresh();
        await this.audit({ ...traced, type: "commit.intent", feeSat: batch.feeSat, block: String(check.block), safeState: "ok", deployed: check.deployed });
        await authorize?.();
        // Sign afresh before every definite unpaid attempt; a restarted backend may have forgotten it.
        batch.signature ??= "requested";
        await this.phoenixd.lnurlAuth(response.signAccAbstOpK1Lnurl);
        batch.signature = "done";
        await this.audit({ ...traced, type: "commit.payment_intent" });
        await authorize?.();
        await beforePayment?.();
        await owned?.();
        batch.attempted = true;
        try {
          const sent = await this.phoenixd.payInvoice(response.feeInvoiceLn);
          if (!same(sent.paymentHash, batch.paymentHash) || sent.recipientAmountSat !== batch.feeSat) throw new VaultError("Payment response mismatch.");
          batch.paid = true;
        } catch (error) {
          const after = await this.phoenixd.getOutgoingByHash(batch.paymentHash).catch(() => undefined);
          if (after?.status === "succeeded") batch.paid = true;
          else if (after?.status === "failed" || (after?.status === "none" && error instanceof PaymentFailedError)) {
            await this.outcome({ ...traced, type: "commit.payment_failed" });
            // A definite failure permits a later explicit retry; unknown outcomes never do.
            batch.attempted = false;
            return { ...base, status: "payment_failed", next: `Payment failed. Retry commit before expiry after reviewing the payment record.${replayWarning(batch)}` };
          } else {
            await this.outcome({ ...traced, type: "commit.payment_unknown" });
            return { ...base, status: "payment_unknown", next: `Reconcile get_outgoing_by_hash; funds may have left.${replayWarning(batch)}` };
          }
        }
        await this.outcome({ ...traced, type: "commit.paid" });
      }
    }
    const deadline = Date.now() + waitMs;
    do {
      let receipt: ReportedReceipt | undefined;
      try {
        receipt = (await this.backendReceipts()).find(row => same(row.userOpHash, response.userOpHash));
      } catch { /* A failed lookup cannot undo a payment or prove an EVM failure. */ }
      if (receipt) {
        // The fee is paid, so the check against the chain only adds fields.
        const checked = await this.confirmed(batch.session.address, receipt, deadline);
        const result = { ...base, status: "committed", ...checked };
        await this.outcome({ ...traced, type: "commit.receipt", receipt: checked });
        this.completed.add(key);
        this.batches.delete(key);
        return result;
      }
      if (Date.now() >= deadline) break;
      await delay(Math.min(1000, deadline - Date.now()));
    } while (Date.now() <= deadline);
    return { ...base, status: "pending", next: `Fee paid; EVM result unknown. Call commit or get_receipts again. Do not prepare a replacement blindly.${replayWarning(batch)}` };
  }
}

export function vaultFromEnv(phoenixd: PhoenixdClient): VaultClient | undefined {
  if (!process.env.SATSBRIDGE_URL?.trim()) return undefined;
  return new VaultClient(phoenixd, {
    base: process.env.SATSBRIDGE_URL, instance: (process.env.SATSBRIDGE_INSTANCE || "sepolia") as VaultInstance, rpc: process.env.EVM_RPC_URL || "http://helios:8545",
    dataDir: process.env.VAULT_DATA_DIR || "/data/vault", maxFeeSat: Number(process.env.VAULT_MAX_FEE_SAT || 5000),
    ...(process.env.SATSBRIDGE_SAFE_ADDRESS ? { expectedSafe: process.env.SATSBRIDGE_SAFE_ADDRESS } : {}),
    policyAssets: async () => Object.keys((await loadPolicy(policyPaths(process.env).config))?.mcp.evm.assets ?? {}),
  });
}
