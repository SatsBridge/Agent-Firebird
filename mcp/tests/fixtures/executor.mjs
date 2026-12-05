// The executor over the real vault client and guard, against the fake lnurl2evm,
// Helios and Phoenixd. "restart" keeps only the files and the remote state.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { Executor } from "../../dist/executor/executor.js";
import { mandateYaml, USDC, stack } from "./dca.mjs";
export { goalYaml, MINIMUM, MINUTE, QUOTE, USDC, WETH, mandateYaml } from "./dca.mjs";

export const TOOLS = ["prepare_swap", "commit", "get_receipts"];
export const AMOUNT = "1000000";

export async function world(t, { mode, mandate = {}, chainUp = true, start = true } = {}) {
  const w = await stack(t, mode);
  w.journalFile = `${w.state_dir}/executor.json`;
  w.journal = async () => JSON.parse(await readFile(w.journalFile, "utf8"));
  w.mandate = (patch, name = "dca") => writeFile(`${w.mandateDir}/${name}.yaml`, mandateYaml(patch));
  if (mandate !== null) await w.mandate(mandate);

  w.start = async () => {
    const process = await w.boot();
    const { guard, vault, phoenixd } = process;
    const executor = new Executor({ guard, vault, phoenixd, config: w.config, mandateDir: w.mandateDir, stateDir: w.state_dir, now: w.now, waitMs: 0 });
    await executor.start();
    let ids = 0;
    return Object.assign(process, {
      executor,
      status: (name = "dca") => executor.status(name),
      revision: async (name = "dca") => (await executor.status(name)).revision,
      /** A request of the next free id; a patch replaces any field. */
      async request(patch = {}, name = "dca") {
        return { requestId: `r${++ids}-${w.now()}`, expectedRevision: await this.revision(name), amountIn: AMOUNT, ...patch };
      },
      async swap(patch = {}, name = "dca") { return executor.swap(name, await this.request(patch, name), TOOLS); },
      sync: (name = "dca") => executor.sync(name, TOOLS),
    });
  };
  const first = start ? await w.start() : undefined;
  if (!chainUp) w.state.chain.down = true;

  /** The next operation gets its receipt as soon as its fee is paid. */
  w.autoMine = (process, how) => { process.hooks.paid = async () => {
    const { operations } = await w.journal();
    w.mine(operations.at(-1).userOpHash, how);
  }; };
  w.operation = result => { assert.equal(result.status, "operation", JSON.stringify(result)); return result.operation; };
  w.refused = result => { assert.equal(result.status, "refused", JSON.stringify(result)); return result.code; };
  return Object.assign(w, { p: first, token_in: USDC });
}
