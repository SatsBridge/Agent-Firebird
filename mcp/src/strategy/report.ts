// The report of the DCA. Codes and numbers are fields; text from outside is data.
import { plainText } from "../server.js";
import type { Mode, Policy } from "../policy/engine.js";
import { VaultError } from "../vault/lnurl.js";
import type { VaultClient } from "../vault/client.js";
import { deadlineClosed, goalReached } from "./goal.js";
import { committed, ratePaused, type State, type Tick } from "./journal.js";
import { blockedBy, planError, type Loaded, type Mandate } from "./mandate.js";
import { assumed, outlook, type Assume, type Limits, type OutlookInput, type Pause } from "./outlook.js";

const LISTED = 20;
const iso = (at: number | undefined) => at ? new Date(at).toISOString() : undefined;

export function tickView({ at, reason, ...tick }: Tick) {
  return { at: new Date(at).toISOString(), ...tick, ...(reason === undefined ? {} : { reason_data: plainText(reason) }) };
}

/** The pause of a goal that only a person lifts. A reached goal has none. */
function goalPause(state: State, mandate: Mandate | undefined, mode: Mode, now: number): Pause | undefined {
  const goal = mandate?.goal;
  if (!goal || goalReached(goal, state.mandates[mandate.id], mode)) return undefined;
  if (deadlineClosed(goal, now)) return { code: "deadline", since: goal.deadline };
  return ratePaused(state, mandate) ? { code: "rate", since: new Date(state.price!.since).toISOString() } : undefined;
}

function pauses(state: State, mandate: Mandate | undefined, now: number, goal: Pause | undefined): string[] {
  return [
    ...(state.paused.agent === undefined ? [] : ["agent"]),
    ...(state.paused.failures === undefined ? [] : ["failures"]),
    ...(mandate?.enabled === false ? ["mandate"] : []),
    ...(mandate && blockedBy({ ...mandate, enabled: true }, now) === "expired" ? ["expired"] : []),
    ...(state.ticks.some(tick => tick.outcome === "unknown") ? ["unknown"] : []),
    ...(goal ? [goal.code] : []),
  ];
}

async function balances(vault: VaultClient, safe: string | undefined, mandate: Mandate | undefined) {
  if (!safe) return { unavailable: "no_safe_address" };
  const tokens = mandate ? [mandate.token_in, mandate.token_out] : [];
  try {
    const read = await vault.holdingsOf(safe, tokens);
    const rows = tokens.map((address, index) => {
      const { balance } = read.tokens[index]!;
      return { address, ...(balance === undefined ? { unavailable: "balance_unavailable" } : { balance: String(balance) }) };
    });
    return { safe, block: read.block, time: new Date(read.time * 1000).toISOString(), eth: String(read.native),
      ...(rows.length ? { token_in: rows[0], token_out: rows[1] } : {}) };
  } catch (error) {
    return { safe, unavailable: error instanceof VaultError ? error.message : "The balances could not be read." };
  }
}

export type Facts = {
  loaded: Loaded; state: State | undefined; mode: Mode; spendEnabled: boolean; now: number; vault: VaultClient;
  policy: Policy | undefined; limits: () => Promise<unknown>; assume?: Assume;
};

async function goalOf({ state, mode, now, policy, limits, assume }: Facts, mandate: Mandate | undefined, budgetLeft: bigint, pause: Pause | undefined) {
  const goal = mandate?.goal;
  const plan = state?.plan;
  if (!goal || !plan) return {};
  const input: OutlookInput = {
    mandate: { ...mandate, goal }, plan, account: state.mandates[mandate.id], mode, now, budgetLeft,
    ticks: state.ticks, lastTickAt: state.lastTickAt, policy, limits: await limits().catch(() => undefined) as Limits | undefined,
    ...(pause ? { pause } : {}),
  };
  return { goal: { ...outlook(input), ...(assume && Object.keys(assume).length ? { assumed: assumed(input, assume) } : {}) } };
}

export async function buildReport(facts: Facts) {
  const { loaded, state, mode, spendEnabled, now, vault } = facts;
  const mandate = loaded.status === "ok" ? loaded.mandate : undefined;
  const head = { mandate: mandate ? { status: loaded.status, ...mandate } : { status: loaded.status }, mode, spend_enabled: spendEnabled };
  if (!state) return { ...head, error: "state_unreadable" };
  const account = mandate ? state.mandates[mandate.id] : undefined;
  const { plan } = state;
  const spent = BigInt(account?.spent ?? 0);
  const held = mandate ? committed(state, mandate.id) : 0n;
  const used = mode === "paper" ? BigInt(account?.paper ?? 0) : held;
  const remaining = plan && BigInt(plan.budget) > used ? BigInt(plan.budget) - used : 0n;
  const outside = plan && mandate ? planError(plan, mandate) : undefined;
  const pause = goalPause(state, mandate, mode, now);
  const paused = pauses(state, mandate, now, pause);
  const next = account?.nextEligibleAt;
  const reached = !!mandate?.goal && goalReached(mandate.goal, account, mode);
  // A goal buys a budget remainder too.
  const least = mandate?.goal ? 1n : BigInt(plan?.amountIn ?? 0);
  const goalView = await goalOf(facts, mandate, remaining, pause);
  // Reverts that are not final cover the rest of the goal: the tick waits for them.
  const covered = !reached && goalView.goal?.need === "0";
  const status = reached ? "done"
    : paused.length ? "paused"
    : !mandate || !plan || outside ? "off"
    : state.ticks.some(tick => tick.outcome === "open") ? "open"
    : remaining < least ? "done"
    : covered || (next && now < next) ? "waiting" : "ready";
  return {
    ...head, state: status, paused,
    ...(plan ? { plan, remaining: String(remaining) } : {}),
    ...(outside ? { plan_error: outside } : {}),
    ...goalView,
    lastTickAt: iso(state.lastTickAt), nextEligibleAt: iso(next),
    spent: String(spent), reserved: String(held - spent), paperSpent: account?.paper ?? "0",
    buys: account?.buys ?? 0, guaranteedOut: account?.guaranteedOut ?? "0",
    ticks: state.ticks.slice(-LISTED).reverse().map(tickView),
    balances: await balances(vault, state.safe, mandate),
  };
}
export type Report = Awaited<ReturnType<typeof buildReport>>;
