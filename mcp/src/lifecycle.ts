// One order of start and shutdown for both transports: take no new work, wait
// for the started work, close, and only then give up the spend lock.
import { setTimeout as delay } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Activity, type DrainLimits } from "./activity.js";
import { startHttp, type HttpOptions } from "./http.js";
import type { PolicyGuard } from "./policy/guard.js";
import type { Scope } from "./toolsets.js";
import type { VaultClient } from "./vault/client.js";

// Time to write the last results to stdout.
const FLUSH_MS = 250;

export type ServeOptions = {
  createServer: (activity: Activity, scope: Scope) => McpServer;
  guard: PolicyGuard;
  vault?: VaultClient | undefined;
  http?: Omit<HttpOptions, "createServer" | "activity"> | undefined;
  limits?: DrainLimits | undefined;
};

export async function serve({ createServer, guard, vault, http, limits = {} }: ServeOptions): Promise<void> {
  const activity = new Activity();
  let close: () => Promise<boolean>;
  if (http) {
    try {
      close = (await startHttp({ ...http, ...limits, createServer, activity })).close;
    } catch (error) {
      // Nothing was served, so nothing is in progress.
      vault?.end();
      await guard.close();
      throw error;
    }
  } else {
    serveStdio(() => createServer(activity, "full"), { onerror: () => console.error("MCP transport error") });
    close = async () => {
      activity.stop();
      const drained = await activity.drain(limits);
      await delay(FLUSH_MS);
      return drained;
    };
  }

  let lost = false, closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      // If work is still running, the lock stays with the process until it is gone.
      if (await close() && !lost) {
        vault?.end();
        await guard.close();
      }
    } catch {
      console.error("MCP shutdown failed.");
    }
    process.exit(lost ? 1 : 0);
  };
  void guard.lost.then(() => {
    console.error("The spend lock was lost. Shutting down; reconcile any payment in progress.");
    lost = true;
    // No new login signature either. A restart takes the lock again and restores.
    vault?.end();
    void shutdown();
  });
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  if (!http) process.stdin.once("end", () => void shutdown());
}
