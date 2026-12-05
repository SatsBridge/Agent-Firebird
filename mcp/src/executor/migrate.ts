// Moves dca.json into executor.json, once. The old file stays under another name.
import { readFile, rename } from "node:fs/promises";
import { writeAtomic, type Owned } from "../policy/ledger.js";
import { controlOf, emptyState, exists, journalFile, legacyFile, stateSchema, type State } from "./journal.js";
import { legacyMandate, legacyState } from "./legacy.js";

/** The one mandate that the old DCA had. */
const NAME = "dca";
const REFUSALS_TO_PAUSE = 3;

async function convert(text: string, mandateDir: string, now: number): Promise<State> {
  const old = legacyState.parse(JSON.parse(text));
  const state = emptyState();
  if (old.safe) state.safe = old.safe;
  state.accounts = old.mandates;
  const control = controlOf(state, NAME);
  control.failures = old.failures;
  if (old.paused.agent !== undefined) control.paused.client = old.paused.agent;
  if (old.paused.failures !== undefined) control.paused.failures = old.paused.failures;
  if (old.price) {
    const mandate = await legacyMandate(`${mandateDir}/${NAME}.yaml`);
    const inForce = mandate && mandate.goal && old.price.count >= REFUSALS_TO_PAUSE && old.price.mandate === mandate.fingerprint;
    if (!mandate || inForce) {
      control.paused.client ??= now;
      control.paused.reason = inForce ? "three refusals by price, moved from the DCA"
        : "a series of refusals by price, and the old mandate cannot be read to check it";
    }
  }
  const seen = new Map<number, number>();
  state.operations = old.ticks.map(({ outcome, baseAmount: _base, sizing: _sizing, ...tick }) => {
    const again = seen.get(tick.at) ?? 0;
    seen.set(tick.at, again + 1);
    return { ...tick, requestId: `legacy:${tick.at}${again ? `-${again}` : ""}`, name: NAME, revision: "legacy", state: outcome };
  }) as State["operations"];
  return stateSchema.parse(state);
}

/** Does nothing once executor.json exists, apart from finishing the rename. */
export async function migrate(stateDir: string, mandateDir: string, owned: Owned, now: number): Promise<void> {
  const old = legacyFile(stateDir);
  if (!await exists(old)) return;
  if (!await exists(journalFile(stateDir))) {
    const state = await convert(await readFile(old, "utf8"), mandateDir, now);
    await writeAtomic(journalFile(stateDir), JSON.stringify(state), owned);
  }
  await owned();
  await rename(old, `${old}.migrated`);
}
