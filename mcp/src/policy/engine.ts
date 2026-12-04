import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";

export const TOOL_PREFIX = "mcp__firebird__";

export type Mode = "enforce" | "observe" | "paper";

const decisionSchema = z.object({
  decision: z.enum(["allow", "ask", "deny"]),
  mode: z.enum(["enforce", "observe", "paper"]),
  source: z.string(),
  code: z.string(),
  matched_by: z.string(),
  reason: z.string(),
  cost_sat: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  decision_id: z.string().regex(/^[A-Za-z0-9_-]{0,64}$/),
  evm_spend: z.record(z.string(), z.string().regex(/^\d+$/)).optional(),
  approval: z.object({ digest: z.string().regex(/^[0-9a-f]{64}$/), question: z.string().min(1).max(8192) }).optional(),
});
export type Decision = z.infer<typeof decisionSchema>;

export type Call = { session: string; tool: string; args: unknown; snapshot: unknown };
export type EngineRecord = {
  decision_id: string; session_id?: string; tool: string; mode?: Mode;
  cost_sat?: number; code?: string; status?: string;
};

export interface PolicyEngine {
  decide(call: Call): Promise<Decision>;
  record(kind: "intent" | "outcome", record: EngineRecord): Promise<boolean>;
}

export const engineError = (reason: string): Decision => ({
  decision: "deny", mode: "enforce", source: "mcp.server", code: "engine_error",
  matched_by: "", reason, cost_sat: 0, decision_id: "",
});

export type PagOptions = { binary: string; config: string; timeoutMs?: number };

export class PagEngine implements PolicyEngine {
  constructor(private readonly options: PagOptions) {}

  async decide(call: Call): Promise<Decision> {
    try {
      const out = await this.exec(["--host", "mcp"], {
        hook_event_name: "PreToolUse", session_id: call.session, cwd: "/",
        tool_name: `${TOOL_PREFIX}${call.tool}`,
        tool_input: { args: call.args, snapshot: call.snapshot },
      });
      return decisionSchema.parse(JSON.parse(out));
    } catch (error) {
      const cause = error instanceof ProcessError ? error.message : "unreadable answer";
      console.error(`policy audit: engine_error for ${call.tool}: ${cause}`);
      return engineError("the policy engine gave no usable answer");
    }
  }

  async record(kind: "intent" | "outcome", { tool, ...record }: EngineRecord): Promise<boolean> {
    const { decision_id, session_id, ...rest } = record;
    try {
      await this.exec(["record", "--kind", kind], { decision_id, session_id, tool_name: `${TOOL_PREFIX}${tool}`, ...rest });
      return true;
    } catch (error) {
      console.error(`policy audit: ${kind} of ${tool} was not recorded: ${error instanceof ProcessError ? error.message : "failed"}`);
      return false;
    }
  }

  private exec(args: string[], input: unknown): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.binary, [...args, "--config", this.options.config], { stdio: ["pipe", "pipe", "inherit"] });
      let out = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new ProcessError("no answer in time")); }, this.options.timeoutMs ?? 2000);
      child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
      child.once("error", () => { clearTimeout(timer); reject(new ProcessError("could not start")); });
      child.once("close", code => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new ProcessError(`exit code ${code}`));
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(input));
    });
  }
}
class ProcessError extends Error {}

const sum = z.number().int().nonnegative();
const modeSchema = z.enum(["enforce", "observe", "paper"]);
const units = z.string().regex(/^\d+$/);
const evmSchema = z.object({
  recipients: z.array(z.string()),
  contracts: z.array(z.string()),
  allow_raw_calls: z.boolean(),
  assets: z.record(z.string(), z.object({ max_batch: units, max_daily: units, ask_above: units.optional() })),
  gas_caps: z.record(z.string(), sum),
  swaps: z.object({
    max_slippage_bps: sum,
    pairs: z.array(z.object({ token_in: z.string(), token_out: z.string(), min_rate: z.object({ in: units, out: units }) })),
  }).optional(),
});

const policySchema = z.object({
  mode: modeSchema.default("enforce"),
  mcp: z.object({
    limits: z.object({ max_payment_sat: sum, session_budget_sat: sum, daily_budget_sat: sum, ask_above_sat: sum.optional() }),
    lightning_fee_reserve: z.object({ base_sat: sum, ppm: sum }),
    tools: z.record(z.string(), z.object({ kind: z.enum(["read", "write", "spend"]), mode: modeSchema.optional() }).loose()),
    evm: evmSchema,
  }),
});
export type Policy = z.infer<typeof policySchema> & { hash: string };

export async function loadPolicy(path: string): Promise<Policy | undefined> {
  try {
    const data = await readFile(path);
    return { ...policySchema.parse(parse(data.toString("utf8"))), hash: createHash("sha256").update(data).digest("hex") };
  } catch {
    return undefined;
  }
}

export const toolMode = (policy: Policy | undefined, tool: string): Mode =>
  policy ? policy.mcp.tools[tool]?.mode ?? policy.mode : "enforce";
