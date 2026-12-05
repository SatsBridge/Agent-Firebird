import { readFileSync } from "node:fs";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { httpOptions, startHttp } from "./http.js";
import { PhoenixdClient } from "./phoenixd/client.js";
import { vaultFromEnv } from "./vault/client.js";
import { createServer } from "./server.js";
import { PagEngine } from "./policy/engine.js";
import { createGuard } from "./policy/guard.js";
import { policyPaths } from "./policy/paths.js";
import { Dca } from "./strategy/dca.js";

try {
  const password = readFileSync("/run/secrets/phoenixd_password", "utf8").trim();
  if (!password) throw new Error("empty secret");
  const client = new PhoenixdClient("http://phoenixd:9740", password);
  const vault = vaultFromEnv(client);
  const options = httpOptions(process.env);
  const { binary, config, stateDir } = policyPaths(process.env);
  const guard = await createGuard({ engine: new PagEngine({ binary, config }), phoenixd: client, vault, config, stateDir });
  // One for the process: its journal and its tick are not per session.
  const dca = vault ? new Dca({ guard, vault, phoenixd: client, config, mandateDir: process.env.STRATEGY_DIR || "/etc/firebird/strategy", stateDir }) : undefined;
  if (options) {
    const server = await startHttp({ ...options, createServer: (activity, scope) => createServer(client, vault, guard, activity, scope, dca) });
    const stop = () => {
      void server.close().finally(async () => {
        vault?.close();
        await guard.close();
        process.exit();
      });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } else {
    serveStdio(() => createServer(client, vault, guard, undefined, "full", dca), {
      onerror: () => console.error("MCP transport error"),
    });
    // The vault event stream keeps the process alive until it is closed.
    process.stdin.once("end", () => vault?.close());
  }
} catch {
  console.error("MCP startup failed. Check the Phoenixd password secret, the MCP transport and token, and vault configuration.");
  process.exitCode = 1;
}
