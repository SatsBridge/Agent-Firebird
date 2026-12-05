// A whole MCP process, as index.js builds it, over fake services. With a port: HTTP.
import { setTimeout as delay } from "node:timers/promises";
import { createGuard } from "../../dist/policy/guard.js";
import { serve } from "../../dist/lifecycle.js";
import { createServer } from "../../dist/server.js";
import { VaultClient } from "../../dist/vault/client.js";
import { fakeEngine, fakePhoenixd } from "./policy.mjs";
import { backend } from "./vault.mjs";

const [config, stateDir, payMs, paymentDrainMs, port] = process.argv.slice(2);
const remote = await backend();
const phoenixd = { ...fakePhoenixd(), lnurlAuth: remote.phoenixd.lnurlAuth };
const pay = phoenixd.payInvoice;
phoenixd.payInvoice = async invoice => {
  console.error("paying");
  // "never": a payment that does not come back, with nothing to keep the process alive.
  await (payMs === "never" ? new Promise(() => {}) : delay(Number(payMs)));
  return pay(invoice);
};
const vault = new VaultClient(phoenixd, { base: remote.base, rpc: `${remote.base}/rpc`, dataDir: `${stateDir}/vault`, maxFeeSat: 100 });
const guard = await createGuard({ engine: fakeEngine(), phoenixd, vault, config, stateDir });
const http = port ? { token: "test-token-0123456789", host: "127.0.0.1", port: Number(port) } : undefined;
await serve({ guard, vault, http, createServer: (activity, scope) => createServer(phoenixd, vault, guard, activity, scope),
  limits: { drainMs: 300, paymentDrainMs: Number(paymentDrainMs) } });
// Tells the test that HTTP listens.
if (http) console.log("listening");
