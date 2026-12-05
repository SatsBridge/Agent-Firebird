// What the executor spent, what it reserves, which request ids are used and why
// a mandate is paused. One writer only: the holder of the spend lock.
import { access } from "node:fs/promises";
import { z } from "zod";
import { readOptional, writeAtomic, type Owned } from "../policy/ledger.js";

const KEPT_OPERATIONS = 200;
const FAILURES_TO_PAUSE = 3;

const units = z.string().regex(/^\d+$/);
const time = z.number().int().nonnegative();
const stateName = z.enum(["preparing", "open", "unknown", "price_refused", "bought", "reverted", "not_bought", "refused", "aborted", "paper"]);
export type StateName = z.infer<typeof stateName>;

/** What stays of an operation for ever, so that its id is never run again. */
const usedShape = {
  requestId: z.string(), name: z.string(), mandateId: z.string(), revision: z.string(),
  mode: z.enum(["enforce", "observe", "paper"]), amountIn: units, minOut: units.optional(), notAfter: z.string().optional(),
  at: time, state: stateName, code: z.string().optional(), userOpHash: z.string().optional(), txHash: z.string().optional(),
};
const usedSchema = z.object(usedShape).strict();
export type Used = z.infer<typeof usedSchema>;
const operationSchema = z.object({
  ...usedShape,
  /** The slot before this operation took it. */
  slotBefore: time.optional(),
  reason: z.string().optional(), paymentHash: z.string().optional(), decisionId: z.string().optional(),
  paymentStarted: z.boolean().optional(), feeSat: z.number().optional(), expectedOut: units.optional(),
  minimumOut: units.optional(), refundPending: z.boolean().optional(), intervalMinutes: z.number().int().positive().optional(),
}).strict();
export type Operation = z.infer<typeof operationSchema>;
const accountSchema = z.object({ spent: units, paper: units, buys: time, guaranteedOut: units, nextEligibleAt: time }).strict();
export type Account = z.infer<typeof accountSchema>;
const controlSchema = z.object({
  failures: time,
  paused: z.object({ client: time.optional(), failures: time.optional(), reason: z.string().optional() }).strict(),
}).strict();
export type Control = z.infer<typeof controlSchema>;
export const stateSchema = z.object({
  version: z.literal(1), safe: z.string().optional(),
  /** Sums and slots of each mandate id. */
  accounts: z.record(z.string(), accountSchema),
  /** Pauses and the series of failures of each mandate name: a new id does not lift them. */
  mandates: z.record(z.string(), controlSchema),
  operations: z.array(operationSchema), used: z.array(usedSchema),
}).strict();
export type State = z.infer<typeof stateSchema>;

export const emptyState = (): State => ({ version: 1, accounts: {}, mandates: {}, operations: [], used: [] });
const emptyAccount = (): Account => ({ spent: "0", paper: "0", buys: 0, guaranteedOut: "0", nextEligibleAt: 0 });
const add = (a: string, b: string) => String(BigInt(a) + BigInt(b));

/** Blocks every new swap until it is settled. */
export const unclosed = (operation: Operation) => operation.state === "preparing" || operation.state === "open" || operation.state === "unknown";
const unsettled = (operation: Operation) => unclosed(operation) || operation.refundPending === true;

export const accountOf = (state: State, mandateId: string): Account => state.accounts[mandateId] ??= emptyAccount();
export const controlOf = (state: State, name: string): Control => state.mandates[name] ??= { failures: 0, paused: {} };
export const isPaused = (state: State, name: string) => {
  const paused = state.mandates[name]?.paused;
  return paused?.client !== undefined || paused?.failures !== undefined;
};

/** What the budget of a mandate already holds: spent and reserved. */
export function committed(state: State, mandateId: string): bigint {
  return state.operations.filter(item => item.mandateId === mandateId && item.mode !== "paper" && unsettled(item))
    .reduce((sum, item) => sum + BigInt(item.amountIn), BigInt(state.accounts[mandateId]?.spent ?? 0));
}

/** The outcome of an operation. A held revert only turns into a purchase. */
export function close(state: State, operation: Operation, outcome: Exclude<StateName, "preparing" | "open">, patch: Partial<Operation> = {}): void {
  const late = operation.state === "reverted" && operation.refundPending === true && outcome === "bought";
  if (operation.state !== "open" && operation.state !== "preparing" && !late) throw new Error("The operation is already closed.");
  Object.assign(operation, patch, { state: outcome });
  if (late) delete operation.refundPending;
  const account = accountOf(state, operation.mandateId);
  const control = controlOf(state, operation.name);
  // A price refusal costs nothing: the slot is as before.
  if (outcome === "price_refused" && operation.slotBefore !== undefined) account.nextEligibleAt = operation.slotBefore;
  if (outcome === "paper") account.paper = add(account.paper, operation.amountIn);
  if (outcome === "bought") {
    account.spent = add(account.spent, operation.amountIn);
    account.guaranteedOut = add(account.guaranteedOut, operation.minimumOut ?? "0");
    account.buys++;
    control.failures = 0;
  } else if (outcome === "reverted" || (outcome === "not_bought" && operation.code === "payment_failed")) {
    if (++control.failures >= FAILURES_TO_PAUSE) control.paused.failures ??= operation.at;
  }
}

/** The word of a person about an unknown operation. */
export function resolve(state: State, userOpHash: string, verdict: "bought" | "failed"): Operation {
  const operation = state.operations.find(item => item.userOpHash?.toLowerCase() === userOpHash.toLowerCase());
  if (operation?.state !== "unknown") throw new Error("No unknown operation has this userOpHash.");
  operation.state = "open";
  close(state, operation, verdict === "bought" ? "bought" : "not_bought", { code: "resolved" });
  return operation;
}

const compact = (operation: Operation): Used => usedSchema.parse(Object.fromEntries(
  Object.entries(operation).filter(([key]) => key in usedShape)));

/** Old settled operations lose their details, never their id. */
function trim(state: State): void {
  let surplus = state.operations.filter(item => !unsettled(item)).length - KEPT_OPERATIONS;
  if (surplus <= 0) return;
  state.operations = state.operations.filter(item => {
    if (unsettled(item) || surplus <= 0) return true;
    surplus--;
    state.used.push(compact(item));
    return false;
  });
}

export const journalFile = (stateDir: string) => `${stateDir}/executor.json`;
export const legacyFile = (stateDir: string) => `${stateDir}/dca.json`;
export const exists = (path: string) => access(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

export class Journal {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly stateDir: string, private readonly owned: Owned) {}

  /** Throws for a file that cannot be read in full, and for a lost one: it is never taken as empty. */
  async read(): Promise<State> {
    const text = await readOptional(journalFile(this.stateDir));
    if (text !== undefined) return stateSchema.parse(JSON.parse(text));
    const old = legacyFile(this.stateDir);
    if (await exists(old) || await exists(`${old}.migrated`)) throw new Error("The executor journal is missing.");
    return emptyState();
  }

  /** Changes run one by one. Keep the edit short: no network call belongs in it. An edit that throws writes nothing. */
  change<T>(edit: (state: State) => T): Promise<T> {
    const result = this.queue.then(async () => {
      const state = await this.read();
      const value = edit(state);
      trim(state);
      await writeAtomic(journalFile(this.stateDir), JSON.stringify(state), this.owned);
      return value;
    });
    this.queue = result.catch(() => {});
    return result;
  }
}
