import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { PaymentFailedError, PaymentUnknownError } from "../../dist/phoenixd/client.js";

export const HASH = "cd".repeat(32);

export const openGuard = {
  run: (call, work) => work({ args: call.args, decisionId: "test", authorize: async () => {} }),
  describe: async () => ({}),
};

export function fakePhoenixd() {
  const state = { chain: "testnet3", amountMsat: 10_000, hash: HASH, outgoing: { status: "none" }, history: [], pays: [], outcome: "ok" };
  return {
    state,
    getInfo: async () => ({ chain: state.chain }),
    decodeInvoice: async () => ({ chain: state.chain, amount: state.amountMsat, paymentHash: state.hash }),
    getOutgoingByHash: async () => state.outgoing,
    listOutgoing: async ({ offset = 0, limit = 200 } = {}) => state.history.slice(offset, offset + limit),
    payInvoice: async invoice => {
      state.pays.push(invoice);
      if (state.outcome === "failed") throw new PaymentFailedError("no route", state.hash);
      if (state.outcome === "unknown") throw new PaymentUnknownError("timeout");
      return { recipientAmountSat: 10, routingFeeSat: 1, paymentId: "id", paymentHash: state.hash, paymentPreimage: "p" };
    },
  };
}

export function fakeEngine() {
  const engine = {
    calls: [], records: [], recordOk: true,
    answer: { decision: "allow", mode: "enforce", code: "", matched_by: "", reason: "ok", cost_sat: 16 },
    decide: async call => { engine.calls.push(structuredClone(call)); return { decision_id: `d${engine.calls.length}`, source: "mcp.allow", ...engine.answer }; },
    record: async (kind, record) => { engine.records.push({ kind, ...record }); return engine.recordOk; },
  };
  return engine;
}

export const policyYaml = (mode = "enforce") => `config_version: 1
mode: ${mode}
mcp:
  tool_prefix: mcp__firebird__
  limits: {max_payment_sat: 100, session_budget_sat: 300, daily_budget_sat: 1000}
  lightning_fee_reserve: {base_sat: 5, ppm: 10000}
  evm:
    recipients: ["0x1111111111111111111111111111111111111111"]
    contracts: []
    allow_raw_calls: false
    assets:
      native: {max_batch: "1000", max_daily: "3000"}
    gas_caps: {call_gas_limit: 5000000, verification_gas_limit: 5000000, pre_verification_gas: 600000, max_fee_per_gas: 50000000000, max_priority_fee_per_gas: 10000000000, paymaster_verification_gas_limit: 500000, paymaster_post_op_gas_limit: 500000}
  tools:
    pay_invoice: {kind: spend}
    prepare_batch: {kind: write}
    commit: {kind: spend, max_fee_sat: 100}
    create_invoice: {kind: write, max_amount_sat: 5000, require_amount: true}
    get_info: {kind: read}
`;

export async function policyDir(t, mode) {
  const dir = await mkdtemp(`${tmpdir()}/firebird-policy-`);
  const config = `${dir}/policygate.yaml`;
  await writeFile(config, policyYaml(mode));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, config, state: `${dir}/state`, holds: async (file = "holds.json") => JSON.parse(await readFile(`${dir}/state/${file}`, "utf8")).holds };
}
