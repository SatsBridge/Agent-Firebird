// Verdict on the `firebird` entry of an MCP client's configuration, for
// scripts/connect-stdio.sh. Reads the configuration on stdin. What it prints
// about another entry holds no argument, header, environment or URL secrets.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MIN_TIMEOUT_SECONDS = 600;
const CLIENTS = ["claude", "codex", "qwen"] as const;

export type Client = (typeof CLIENTS)[number];

export type Verdict = {
  readonly details: string[];
  readonly shadows: string[];
  readonly state: "absent" | "different" | "same";
};

type Json = {
  readonly [key: string]: unknown;
  readonly args?: unknown;
  readonly bearer_token_env_var?: unknown;
  readonly command?: unknown;
  readonly env?: unknown;
  readonly env_http_headers?: unknown;
  readonly env_vars?: unknown;
  readonly headers?: unknown;
  readonly http_headers?: unknown;
  readonly httpUrl?: unknown;
  readonly mcpServers?: unknown;
  readonly projects?: unknown;
  readonly firebird?: unknown;
  readonly timeout?: unknown;
  readonly tool_timeout_sec?: unknown;
  readonly transport?: unknown;
  readonly type?: unknown;
  readonly url?: unknown;
};

/** The entry as the clients describe it, with the timeout in seconds. */
type Entry = {
  readonly server: Json;
  readonly timeoutSeconds: number | undefined;
};

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parse = (client: Client, input: string): Json | undefined => {
  if (input.trim() === "") {
    return undefined;
  }

  try {
    const value: unknown = JSON.parse(input);

    if (isObject(value)) {
      return value;
    }
  } catch {
    // The parser's message quotes the input, which may hold a token.
  }

  throw new Error(`cannot parse the ${client} configuration`);
};

const ownEntry = (holder: unknown): Json | undefined => {
  const servers = isObject(holder) ? holder.mcpServers : undefined;
  const entry = isObject(servers) ? servers.firebird : undefined;

  return isObject(entry) ? entry : undefined;
};

const seconds = (value: unknown, perSecond: number): number | undefined =>
  typeof value === "number" ? value / perSecond : undefined;

const readEntry = (client: Client, config: Json): Entry | undefined => {
  if (client === "codex") {
    const { transport } = config;

    return isObject(transport)
      ? {
          server: transport,
          timeoutSeconds: seconds(config.tool_timeout_sec, 1),
        }
      : undefined;
  }

  const server = ownEntry(config);

  return server === undefined
    ? undefined
    : { server, timeoutSeconds: seconds(server.timeout, 1000) };
};

const isOurs = (entry: Entry, container: string): boolean => {
  const { args, command, httpUrl, type, url } = entry.server;
  const expected = ["exec", "-i", container, "node", "dist/bridge.js"];

  return (
    (type === "stdio" || type === undefined) &&
    url === undefined &&
    httpUrl === undefined &&
    command === "docker" &&
    Array.isArray(args) &&
    JSON.stringify(args) === JSON.stringify(expected) &&
    (entry.timeoutSeconds ?? 0) >= MIN_TIMEOUT_SECONDS
  );
};

const printable = (text: string): string => text.replace(/\p{Cc}/gu, "?");

/** The program's name alone: a command line may carry a token. */
const programName = (command: string): string =>
  command.trim().split(/\s/)[0]?.split(/[/\\]/).at(-1) ?? "";

const bareUrl = (value: string): string => {
  try {
    const url = new URL(value);

    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "(unreadable)";
  }
};

const maskedNames = (value: unknown): readonly string[] => {
  if (Array.isArray(value)) {
    return value.filter((name) => typeof name === "string");
  }

  return isObject(value) ? Object.keys(value) : [];
};

const describeEntry = ({ server, timeoutSeconds }: Entry): string[] => {
  const url = server.url ?? server.httpUrl;
  const headers = [
    ...maskedNames(server.headers),
    ...maskedNames(server.http_headers),
    ...maskedNames(server.env_http_headers),
    ...(typeof server.bearer_token_env_var === "string"
      ? ["authorization"]
      : []),
  ];
  const variables = [
    ...maskedNames(server.env),
    ...maskedNames(server.env_vars),
  ];
  const lines = [
    `type: ${typeof server.type === "string" ? server.type : "not set"}`,
    ...(typeof server.command === "string"
      ? [`command: ${programName(server.command)}`]
      : []),
    ...(Array.isArray(server.args)
      ? [`args: ${String(server.args.length)} (hidden)`]
      : []),
    ...(typeof url === "string" ? [`url: ${bareUrl(url)}`] : []),
    ...headers.map((name) => `header ${name}: ***`),
    ...variables.map((name) => `env ${name}: ***`),
    timeoutSeconds === undefined
      ? "tool timeout: not set"
      : `tool timeout: ${String(timeoutSeconds)} s`,
  ];

  return lines.map(printable);
};

/** Per-directory entries, which win over the user-wide one there. */
const shadowing = (config: Json): string[] => {
  const { projects } = config;

  return isObject(projects)
    ? Object.entries(projects)
        .filter(([, project]) => ownEntry(project) !== undefined)
        .map(([directory]) => printable(directory))
    : [];
};

/**
 * @param input the client's configuration file, or for Codex the output of
 *   `codex mcp get firebird --json`; empty when there is none.
 * @throws {Error} when the input is not a JSON object.
 */
export const classify = (
  client: Client,
  input: string,
  container: string,
): Verdict => {
  const config = parse(client, input);

  if (config === undefined) {
    return { details: [], shadows: [], state: "absent" };
  }

  const shadows = client === "claude" ? shadowing(config) : [];
  const entry = readEntry(client, config);

  if (entry === undefined) {
    return { details: [], shadows, state: "absent" };
  }

  return isOurs(entry, container)
    ? { details: [], shadows, state: "same" }
    : { details: describeEntry(entry), shadows, state: "different" };
};

const readStdin = async (): Promise<string> => {
  let text = "";
  process.stdin.setEncoding("utf8");

  for await (const chunk of process.stdin) {
    text += String(chunk);
  }

  return text;
};

const main = async (): Promise<void> => {
  const [name, container] = process.argv.slice(2);
  const client = CLIENTS.find((candidate) => candidate === name);

  if (client === undefined || container === undefined) {
    throw new Error("usage: client-config.js <client> <container>");
  }

  const verdict = classify(client, await readStdin(), container);

  process.stdout.write(
    [
      verdict.state,
      ...verdict.details.map((line) => `detail: ${line}`),
      ...verdict.shadows.map((directory) => `shadow: ${directory}`),
      "",
    ].join("\n"),
  );
};

const invokedDirectly = (): boolean => {
  const [, script] = process.argv;

  try {
    return (
      script !== undefined &&
      realpathSync(script) === fileURLToPath(import.meta.url)
    );
  } catch {
    return false;
  }
};

if (invokedDirectly()) {
  main().catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : "unknown error";

    process.stderr.write(`${reason}\n`);
    process.exitCode = 2;
  });
}
