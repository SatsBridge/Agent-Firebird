import { readFileSync } from "node:fs";
import { httpOptions } from "./http.js";
import { serve } from "./lifecycle.js";
import { PhoenixdClient } from "./phoenixd/client.js";
import { vaultFromEnv } from "./vault/client.js";
import { createServer } from "./server.js";
import { PagEngine } from "./policy/engine.js";
import { createGuard } from "./policy/guard.js";
import { policyPaths } from "./policy/paths.js";
import { Executor } from "./executor/executor.js";

try {
  const password = readFileSync("/run/secrets/phoenixd_password", "utf8").trim();
  if (!password) throw new Error("empty secret");
  const client = new PhoenixdClient("http://phoenixd:9740", password);
  const vault = vaultFromEnv(client);
  const options = httpOptions(process.env);
  const { binary, config, stateDir } = policyPaths(process.env);
  const guard = await createGuard({ engine: new PagEngine({ binary, config }), phoenixd: client, vault, config, stateDir });
  // One for the process: its journal and its running swap are not per session.
  const executor = vault ? new Executor({ guard, vault, phoenixd: client, config, mandateDir: process.env.MANDATE_DIR || "/etc/firebird/mandates", stateDir }) : undefined;
  await executor?.start();
  await serve({ guard, vault, http: options, createServer: (activity, scope) => createServer(client, vault, guard, activity, scope, executor) });
} catch {
  console.error("MCP startup failed. Check the Phoenixd password secret, the MCP transport and token, and vault configuration.");
  process.exitCode = 1;
}
