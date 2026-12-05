/** The set of tools that a bearer token of the HTTP endpoint opens. */
export type Scope = "full" | "tick" | "read";

const SETS: Record<Exclude<Scope, "full">, ReadonlySet<string>> = {
  tick: new Set(["strategy_tick", "strategy_report"]),
  read: new Set(["get_policy", "get_info", "get_balance", "list_outgoing", "get_outgoing_by_hash", "strategy_report"]),
};

export const allowed = (scope: Scope, tool: string): boolean => scope === "full" || SETS[scope].has(tool);
