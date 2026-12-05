/** The set of tools that a bearer token of the HTTP endpoint opens. */
export type Scope = "full" | "read" | `strategy:${string}`;

const READ: ReadonlySet<string> = new Set(["get_policy", "get_info", "get_balance", "list_outgoing", "get_outgoing_by_hash", "mandate_status", "mandate_quote"]);
/** The token of one mandate: it can do nothing but that mandate. */
const STRATEGY: ReadonlySet<string> = new Set(["get_policy", "mandate_status", "mandate_quote", "mandate_swap", "mandate_sync", "mandate_pause", "mandate_resume"]);

export const allowed = (scope: Scope, tool: string): boolean => scope === "full" || (scope === "read" ? READ : STRATEGY).has(tool);

export const mandateOfScope = (scope: Scope): string | undefined => scope.startsWith("strategy:") ? scope.slice("strategy:".length) : undefined;
