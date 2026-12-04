import { readFileSync } from "node:fs";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { httpOptions, startHttp } from "./http.js";
import { PhoenixdClient } from "./phoenixd/client.js";
import { vaultFromEnv } from "./vault/client.js";
import { createServer } from "./server.js";

try {
  const password = readFileSync("/run/secrets/phoenixd_password", "utf8").trim();
  if (!password) throw new Error("empty secret");
  const client = new PhoenixdClient("http://phoenixd:9740", password);
  const vault = vaultFromEnv(client);
  const options = httpOptions(process.env);
  if (options) {
    const server = await startHttp({ ...options, createServer: activity => createServer(client, vault, activity) });
    const stop = () => {
      void server.close().finally(() => {
        vault?.close();
        process.exit();
      });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } else {
    serveStdio(() => createServer(client, vault), {
      onerror: () => console.error("MCP transport error"),
    });
    // The vault event stream keeps the process alive until it is closed.
    process.stdin.once("end", () => vault?.close());
  }
} catch {
  console.error("MCP startup failed. Check the Phoenixd password secret, the MCP transport and token, and vault configuration.");
  process.exitCode = 1;
}
