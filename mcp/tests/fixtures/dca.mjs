// A DCA over the real vault client and guard, against the fake lnurl2evm,
// Helios and Phoenixd. "restart" keeps only the files and the remote state.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createGuard } from "../../dist/policy/guard.js";
import { loadPolicy, toolMode } from "../../dist/policy/engine.js";
import { Dca } from "../../dist/strategy/dca.js";
import { VaultClient } from "../../dist/vault/client.js";
import { authUrl } from "../../dist/vault/lnurl.js";
import { eventLog } from "./chain.mjs";
import { fakeEngine, policyDir } from "./policy.mjs";
import { backend, receipt, safeAddress } from "./vault.mjs";

export const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
export const WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
export const QUOTE = 21_200_000_000_000n;
export const MINIMUM = "20988000000000";
export const MINUTE = 60_000;
export const mandateYaml = (patch = {}) => Object.entries({ id: "m1", enabled: true, token_in: `"${USDC}"`, token_out: `"${WETH}"`,
  max_amount: '"1000000"', min_interval_minutes: 60, total_budget: '"3000000"', min_rate: '{in: "1000000", out: "20000000000000"}',
  confirm: "finalized", valid_until: '"2099-01-01T00:00:00Z"', ...patch }).map(([key, value]) => `${key}: ${value}`).join("\n");
export const goalYaml = (patch = {}) => `{${Object.entries({ kind: "spend", amount: '"3000000"', deadline: '"2098-01-01T00:00:00Z"',
  catch_up: true, priority: "price", tick_every_minutes: 5, ...patch }).map(([key, value]) => `${key}: ${value}`).join(", ")}}`;
export const PLAN = { amountIn: "1000000", intervalMinutes: 60, budget: "3000000" };
const TOOLS = ["prepare_swap", "commit", "get_receipts"];
const never = () => new Promise(() => {});

/** The remote side, the files and a way to boot processes over them. */
export async function stack(t, mode) {
  const paths = await policyDir(t, mode);
  const dataDir = await mkdtemp(`${tmpdir()}/firebird-dca-`);
  const server = await backend();
  const { state } = server;
  state.chain.quotes.set(500, QUOTE);
  state.chain.tokens.set(USDC.toLowerCase(), 10n ** 9n);
  let nonce = 0;
  Object.defineProperty(state, "operationPatch", { get: () => ({ nonce: String(++nonce) }) });
  const mandateDir = `${dataDir}/strategy`;
  await mkdir(mandateDir);
  const wallet = { signs: [], pays: [], status: new Map(), down: false, logins: 0 };
  let offset = 0;
  const w = {
    ...paths, state_dir: paths.state, dataDir, mandateDir, server, state, wallet, processes: [],
    now: () => Date.now() + offset,
    later(ms) { offset += ms; },
    policy: edit => readFile(paths.config, "utf8").then(text => writeFile(paths.config, edit(text))),
  };

  /** One process: its own clients and guard over the same files. */
  let released;
  w.boot = async () => {
    // After a kill the next process must find the spend lock free.
    await released;
    const hooks = { dead: false, waiting: [] };
    const hash = invoice => createHash("sha256").update(invoice).digest("hex");
    const at = async (name, value) => {
      if (hooks.dead) return never();
      await hooks[name]?.(value);
      return hooks.dead ? never() : undefined;
    };
    const phoenixd = {
      getInfo: async () => { await at("info"); return { chain: "testnet3" }; },
      listOutgoing: async () => [],
      lnurlAuth: async lnurl => {
        const operation = authUrl(lnurl).pathname !== "/login";
        if (operation) { await at("sign"); wallet.signs.push(lnurl); await at("signed"); return; }
        await at("login");
        wallet.logins++;
        return server.phoenixd.lnurlAuth(lnurl);
      },
      decodeInvoice: async invoice => {
        await at("decode");
        return { ...await server.phoenixd.decodeInvoice(invoice), paymentHash: hash(invoice) };
      },
      getOutgoingByHash: async paymentHash => {
        await at("lookup");
        if (wallet.down) throw new Error("down");
        return wallet.status.get(paymentHash) ?? { status: "none" };
      },
      payInvoice: async invoice => {
        await at("pay");
        wallet.pays.push(hash(invoice));
        const result = wallet.payResult ?? "succeeded";
        wallet.status.set(hash(invoice), result === "succeeded" ? { status: "succeeded", sentSat: 11, routingFeeSat: 1 } : { status: result });
        await at("paid");
        if (result !== "succeeded") throw new Error("route");
        return { paymentHash: hash(invoice), recipientAmountSat: 10, routingFeeSat: 1, paymentId: "id", paymentPreimage: "hidden" };
      },
    };
    const vault = new VaultClient(phoenixd, { base: server.base, rpc: `${server.base}/rpc`, dataDir, maxFeeSat: 100,
      timeoutMs: 5000, loginTimeoutMs: 5000, chainTimeoutMs: 5000 });
    const engine = fakeEngine();
    const decide = engine.decide;
    engine.decide = async call => {
      engine.answer.mode = toolMode(await loadPolicy(paths.config), call.tool);
      await at("decide", call.tool);
      return decide(call);
    };
    const guard = await createGuard({ engine, phoenixd, vault, config: paths.config, stateDir: paths.state });
    const process = {
      hooks, phoenixd, vault, engine, guard,
      /** Hangs for ever at a step, like a process that died there. */
      crashAt(name, when = () => true) {
        return new Promise(reached => { hooks[name] = value => { if (!when(value)) return; hooks.dead = true; reached(); }; });
      },
      // A dead process waits for nothing: only its lock goes.
      kill() { hooks.dead = true; vault.close(); released = guard.lock.release(); },
    };
    w.processes.push(process);
    return process;
  };
  t.after(async () => {
    for (const each of w.processes) { await each.guard.lock?.release(); each.vault.close(); }
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  /** Gives the backend and Helios a receipt of an operation. */
  w.mine = (userOpHash, { success = true, finalized = true, differs = false } = {}) => {
    state.receiptRows = [receipt(userOpHash, success)];
    state.chain.finalized = finalized ? 150 : 100;
    state.chain.receipts.set(`0x${"ef".repeat(32)}`, eventLog({ userOpHash, sender: safeAddress, success: differs ? !success : success }));
  };
  return w;
}

export async function world(t, { mode, mandate = {}, plan = PLAN, chainUp = true } = {}) {
  const w = await stack(t, mode);
  const { state, mandateDir } = w;
  w.journalFile = `${w.state_dir}/dca.json`;
  w.journal = async () => JSON.parse(await readFile(w.journalFile, "utf8"));
  w.mandate = patch => writeFile(`${mandateDir}/dca.yaml`, mandateYaml(patch));
  if (mandate !== null) await w.mandate(mandate);
  w.start = async () => {
    const process = await w.boot();
    const { guard, vault, phoenixd } = process;
    const dca = new Dca({ guard, vault, phoenixd, config: w.config, mandateDir, stateDir: w.state_dir, now: w.now, waitMs: 0 });
    return Object.assign(process, { dca, tick: () => dca.tick(TOOLS) });
  };
  const first = await w.start();
  if (!chainUp) state.chain.down = true;
  if (plan) await first.dca.set(plan);

  /** The next operation gets its receipt as soon as its fee is paid. */
  w.autoMine = (process, how) => { process.hooks.paid = async () => {
    const { ticks } = await w.journal();
    w.mine(ticks.at(-1).userOpHash, how);
  }; };
  w.done = result => { assert.equal(result.status, "done", JSON.stringify(result)); return result.tick; };
  w.skipped = result => { assert.equal(result.status, "skipped", JSON.stringify(result)); return result.reason; };
  return Object.assign(w, { p: first });
}
