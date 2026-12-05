import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { authUrl, ownUrl, VaultError } from "./lnurl.js";
import { address, challenge, validateSafe, type Safe } from "./security.js";

/**
 * lnurl2evm instance names, not chains. Both are Sepolia: `sepolia` is the
 * Bitcoin testnet3 deployment; `testnet` on satsbridge.com bills mainnet
 * Lightning, so its invoices fail the testnet3 checks before payment.
 */
export const VAULT_INSTANCES = ["sepolia", "testnet"] as const;
export type VaultInstance = (typeof VAULT_INSTANCES)[number];

const initSchema = z.object({ type: z.literal("init"), sessionK1: challenge, chainId: z.literal(11155111), signSessionK1Lnurl: z.string() });
const ownerSchema = z.object({ type: z.literal("prepareLogin"), sessionK1: challenge, counterpartyKey: z.string(), counterpartyAddress: address });
const loginSchema = z.object({ type: z.literal("logined"), accAbstType: z.literal("safe"), accAbstParams: z.unknown(),
  accAbstAddress: address, accAbstDeployed: z.boolean(), prepareUserOpUrl: z.string(), receiptsUrl: z.string(), authToken: z.string() });
type Event = Record<string, unknown>;
export type Snapshot = { safe: Safe; address: string; deployed: boolean; prepareUrl: string; receiptsUrl: string };
export type SessionOptions = {
  base: string;
  instance: VaultInstance;
  sign: (lnurl: string) => Promise<void>;
  audit: (event: Event) => Promise<void>;
  pin: (address: string, ownerKey: string) => Promise<void>;
  timeoutMs?: number;
  idleMs?: number;
  reconnectMs?: number;
};

export class VaultSession {
  token: string | undefined;
  current: Snapshot | undefined;
  private init: z.infer<typeof initSchema> | undefined;
  private owner: z.infer<typeof ownerSchema> | undefined;
  private readonly listeners = new Set<(event?: Event) => void>();
  private controller: AbortController | undefined;
  private inFlight: Promise<Snapshot> | undefined;
  private readonly signatures: number[] = [];
  private ended = false;
  constructor(private readonly options: SessionOptions) {}

  close(): void {
    this.controller?.abort();
    this.current = undefined;
    this.token = undefined;
    this.init = undefined;
    this.owner = undefined;
    for (const listener of this.listeners) listener();
  }
  end(): void {
    this.ended = true;
    this.close();
  }
  private requireOpen(): void {
    if (this.ended) throw new VaultError("The vault session has ended: the server is shutting down.");
  }
  async login(): Promise<Snapshot> {
    this.requireOpen();
    if (this.current) return this.current;
    this.inFlight ??= this.doLogin().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
  private async doLogin(): Promise<Snapshot> {
    if (!this.controller || this.controller.signal.aborted) {
      this.controller = new AbortController();
      void this.run(this.controller.signal);
    }
    const signal = AbortSignal.timeout(this.options.timeoutMs ?? 75_000);
    const init = this.init ?? initSchema.parse(await this.wait(event => event.type === "init", signal));
    authUrl(init.signSessionK1Lnurl, { base: this.options.base, k1: init.sessionK1, action: "register" });
    const now = Date.now();
    while (this.signatures.length && this.signatures[0]! < now - 600_000) this.signatures.shift();
    if (this.signatures.length >= 10) throw new VaultError("Login signature rate limit reached.");
    await this.options.audit({ type: "login.intent", sessionK1: init.sessionK1, origin: new URL(this.options.base).origin });
    this.requireOpen();
    this.signatures.push(now);
    // Install the listener before signing: the backend can emit logined before the signer returns.
    const stop = new AbortController();
    const logged = this.wait(event => event.type === "logined", AbortSignal.any([signal, stop.signal]));
    let event: Event;
    try {
      [event] = await Promise.all([logged, this.options.sign(init.signSessionK1Lnurl)]);
    } finally { stop.abort(); }
    const login = loginSchema.parse(event);
    const owner = ownerSchema.parse(this.owner);
    if (owner.sessionK1 !== init.sessionK1 || this.init?.sessionK1 !== init.sessionK1) throw new VaultError("Login session changed.");
    const prepareUrl = ownUrl(login.prepareUserOpUrl, this.options.base).href;
    const receiptsUrl = ownUrl(login.receiptsUrl, this.options.base).href;
    const safe = validateSafe(login.accAbstParams, owner.counterpartyKey, owner.counterpartyAddress, login.accAbstAddress);
    await this.options.pin(login.accAbstAddress, owner.counterpartyKey);
    this.current = { safe, address: login.accAbstAddress, deployed: login.accAbstDeployed, prepareUrl, receiptsUrl };
    return this.current;
  }
  private wait(predicate: (event: Event) => boolean, signal: AbortSignal): Promise<Event> {
    return new Promise((resolve, reject) => {
      const finish = (event?: Event) => {
        if (event && !predicate(event)) return;
        this.listeners.delete(finish);
        signal.removeEventListener("abort", abort);
        if (event) resolve(event);
        else reject(new VaultError("Vault session closed or timed out."));
      };
      const abort = () => finish();
      this.listeners.add(finish);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  private dispatch(raw: string): void {
    const data = raw.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data) return;
    let event: Event;
    try { event = z.record(z.string(), z.unknown()).parse(JSON.parse(data)); } catch { return; }
    if (event.type === "init") {
      if (event.sessionK1 !== this.init?.sessionK1 || event.chainId !== 11155111) {
        this.current = undefined; this.owner = undefined; this.init = undefined;
      }
      this.init = initSchema.parse(event);
    } else if (event.type === "prepareLogin") this.owner = ownerSchema.parse(event);
    if (typeof event.authToken === "string" && event.authToken.length <= 16384) this.token = event.authToken;
    for (const listener of this.listeners) listener(event);
  }
  private async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      const connection = new AbortController();
      let timer: ReturnType<typeof setTimeout>;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => connection.abort(), this.options.idleMs ?? 20_000);
      };
      arm();
      try {
        const url = new URL(`/api/v1/vault/${this.options.instance}?prepare=no`, this.options.base);
        const res = await fetch(url, { redirect: "error", signal: AbortSignal.any([signal, connection.signal]),
          headers: { accept: "text/event-stream", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) } });
        if ([401, 422].includes(res.status)) { this.token = undefined; this.current = undefined; this.init = undefined; this.owner = undefined; }
        if (!res.ok || !res.body || !res.headers.get("content-type")?.startsWith("text/event-stream")) {
          await res.body?.cancel();
          throw new VaultError("Vault stream unavailable.");
        }
        failures = 0;
        const decoder = new TextDecoder("utf-8", { fatal: true });
        let buffer = "";
        for await (const chunk of res.body) {
          arm();
          buffer += decoder.decode(chunk, { stream: true });
          if (buffer.length > 1_048_576) throw new VaultError("Vault event too large.");
          let boundary;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            this.dispatch(buffer.slice(0, boundary.index));
            buffer = buffer.slice(boundary.index + boundary[0].length);
          }
        }
      } catch {
        failures++;
      } finally { clearTimeout(timer!); connection.abort(); }
      await delay(Math.min((this.options.reconnectMs ?? 500) * 2 ** Math.min(failures, 6), 30_000), undefined, { signal }).catch(() => undefined);
    }
  }
}
