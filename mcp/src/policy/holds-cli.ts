import { Ledger } from "./ledger.js";
import { acquireLock, ownerCheck } from "./lock.js";
import { PagEngine } from "./engine.js";
import { policyPaths } from "./paths.js";

const USAGE = "Usage: policy-holds list [--paper] | release <payment hash> [--paper]";
const args = process.argv.slice(2).filter(arg => arg !== "--paper");
const paper = process.argv.includes("--paper");
const { binary, config, stateDir } = policyPaths(process.env);
const file = `${stateDir}/${paper ? "paper-holds" : "holds"}.json`;

if (args.length === 1 && args[0] === "list") {
  console.log(JSON.stringify(await new Ledger(file, "operator", ownerCheck(undefined)).read(), null, 2));
} else if (args.length === 2 && args[0] === "release" && /^[0-9a-f]{64}$/i.test(args[1]!)) {
  const lock = await acquireLock(`${stateDir}/spend.lock`);
  if (!lock) {
    console.error("The spend lock is held. Stop the mcp service first.");
    process.exitCode = 1;
  } else {
    const ledger = new Ledger(file, "operator", ownerCheck(lock));
    const hash = args[1]!.toLowerCase();
    const released = await ledger.change(holds => {
      const hold = holds.get(hash);
      if (!hold || hold.status === "settled") return undefined;
      holds.delete(hash);
      return hold;
    });
    if (released) {
      await new PagEngine({ binary, config }).record("outcome", { decision_id: released.decisionId || "operator", tool: released.tool, cost_sat: released.sat, status: "released" });
      console.log(`Released ${released.sat} sat of ${released.tool}.`);
    } else {
      console.error("No open or unknown hold has this payment hash.");
      process.exitCode = 1;
    }
    await lock.release();
  }
} else {
  console.error(USAGE);
  process.exitCode = 2;
}
