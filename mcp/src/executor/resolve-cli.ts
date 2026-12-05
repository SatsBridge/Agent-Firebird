// executor-resolve: a person says how an unknown operation ended. Only while no
// process can spend. A missing receipt is not a reason to say "failed".
import { appendFile, mkdir } from "node:fs/promises";
import { PagEngine } from "../policy/engine.js";
import { Ledger } from "../policy/ledger.js";
import { acquireLock, ownerCheck } from "../policy/lock.js";
import { policyPaths } from "../policy/paths.js";
import { Journal, resolve } from "./journal.js";

const USAGE = "Usage: executor-resolve <userOpHash> bought|failed <reason>";
const [hash = "", verdict, ...words] = process.argv.slice(2);
const reason = words.join(" ").trim();

async function run(verdict: "bought" | "failed"): Promise<void> {
  const { binary, config, stateDir } = policyPaths(process.env);
  const lock = await acquireLock(`${stateDir}/spend.lock`);
  if (!lock) throw new Error("The spend lock is held. Stop the mcp service first.");
  try {
    const owned = ownerCheck(lock);
    const journal = new Journal(stateDir, owned);
    // A dry run first, so that nothing is logged for an operation that cannot be resolved.
    resolve(await journal.read(), hash, verdict);
    const dataDir = process.env.VAULT_DATA_DIR || "/data/vault";
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await appendFile(`${dataDir}/audit.jsonl`, `${JSON.stringify({ at: new Date().toISOString(), type: "executor.resolve", userOpHash: hash, verdict, reason })}\n`, { mode: 0o600, flush: true });
    const operation = await journal.change(state => resolve(state, hash, verdict));
    await new PagEngine({ binary, config }).record("outcome", { decision_id: operation.decisionId || "operator", tool: "commit", cost_sat: operation.feeSat ?? 0, status: `resolved_${verdict}` });
    console.log(`Resolved ${hash} as ${operation.state}.`);
    const held = (await new Ledger(`${stateDir}/holds.json`, "operator", owned).read())
      .find(hold => hold.paymentHash === operation.paymentHash && hold.status !== "settled");
    if (held) console.log(`A hold of ${held.sat} sat remains. After checking the payment: node dist/policy/holds-cli.js release ${held.paymentHash}`);
  } finally {
    await lock.release();
  }
}

if (/^0x[0-9a-fA-F]{64}$/.test(hash) && (verdict === "bought" || verdict === "failed") && reason) {
  await run(verdict).catch((error: unknown) => {
    console.error(error instanceof Error && /^(The spend lock|No unknown operation)/.test(error.message) ? error.message : "The operation could not be resolved: check the executor journal and audit.jsonl.");
    process.exitCode = 1;
  });
} else {
  console.error(USAGE);
  process.exitCode = 2;
}
