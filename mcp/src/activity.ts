import { setTimeout as delay } from "node:timers/promises";

// Time to send the result of a payment that finished late in the shutdown.
const FLUSH_MS = 250;

export type DrainLimits = { drainMs?: number | undefined; paymentDrainMs?: number | undefined };

export class Stopped extends Error {
  constructor() {
    super("The server is shutting down; nothing was started.");
    this.name = "Stopped";
  }
}

/** Work in progress, so that shutdown can refuse new work and wait for the rest. */
export class Activity {
  running = 0;
  spending = 0;
  private stopped = false;

  stop(): void { this.stopped = true; }

  async run<T>(spend: boolean, work: () => Promise<T>): Promise<T> {
    if (this.stopped) throw new Stopped();
    this.running++;
    if (spend) this.spending++;
    try {
      return await work();
    } finally {
      this.running--;
      if (spend) this.spending--;
    }
  }

  /**
   * Waits for the work, longer for a spend, and for `sending` responses.
   * False: work is still running, so nothing that it uses may be released.
   */
  async drain({ drainMs = 10_000, paymentDrainMs = 120_000 }: DrainLimits = {}, sending: () => boolean = () => false): Promise<boolean> {
    const started = Date.now();
    let paidAt = 0;
    for (;;) {
      const now = Date.now();
      if (this.spending) {
        paidAt = now;
        if (now - started >= paymentDrainMs) {
          console.error("A payment was still in progress at shutdown. Reconcile it before any retry.");
          return false;
        }
      } else if (!(this.running || sending()) || (now - started >= drainMs && now - paidAt >= FLUSH_MS)) return !this.running;
      await delay(20);
    }
  }
}
