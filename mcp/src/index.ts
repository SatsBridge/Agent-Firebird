import { readFileSync } from "node:fs";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { PhoenixdClient } from "./phoenixd/client.js";
import { createServer } from "./server.js";

try {
  const password = readFileSync("/run/secrets/phoenixd_password", "utf8").trim();
  if (!password) throw new Error("empty secret");
  const client = new PhoenixdClient("http://phoenixd:9740", password);
  serveStdio(() => createServer(client), {
    onerror: () => console.error("MCP transport error"),
  });
} catch {
  console.error("MCP startup failed. Check the Phoenixd password secret.");
  process.exitCode = 1;
}
