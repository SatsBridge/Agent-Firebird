import { randomUUID } from "node:crypto";
import type { EngineRecord } from "./engine.js";

export const APPROVAL_MS = 120_000;
const MAX_QUESTIONS = 100;

export type Approval = {
  available: boolean;
  answer?: { state: string | undefined; accepted: boolean };
};

export class ApprovalNeeded extends Error {
  constructor(readonly question: string, readonly state: string) {
    super("the spend needs approval");
    this.name = "ApprovalNeeded";
  }
}

export type Asked = { tool: string; digest: string; matchedBy: string; record: EngineRecord; until: number };

export class Questions {
  private readonly waiting = new Map<string, Asked>();

  constructor(private readonly ms: number) {}

  add(question: Omit<Asked, "until">): string {
    const now = Date.now();
    for (const [state, asked] of this.waiting) {
      if (asked.until + this.ms <= now || this.waiting.size >= MAX_QUESTIONS) this.waiting.delete(state);
    }
    const state = randomUUID();
    this.waiting.set(state, { ...question, until: now + this.ms });
    return state;
  }

  take(state: string | undefined): (Asked & { late: boolean }) | undefined {
    const asked = state === undefined ? undefined : this.waiting.get(state);
    if (!asked) return undefined;
    this.waiting.delete(state!);
    return { ...asked, late: Date.now() >= asked.until };
  }
}
