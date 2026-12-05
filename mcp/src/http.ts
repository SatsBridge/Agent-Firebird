import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer as createNodeServer } from "node:http";
import type { AddressInfo } from "node:net";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  isInitializeRequest,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
  type McpServer,
} from "@modelcontextprotocol/server";
import { Activity } from "./activity.js";
import { NAME } from "./executor/mandate.js";
import type { Scope } from "./toolsets.js";

export const MAX_BODY_BYTES = 1024 * 1024;
const PORT = 8790;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type HttpOptions = {
  /** Called once for each session, and for each request without sessions. */
  createServer: (activity: Activity, scope: Scope) => McpServer;
  /** Opens every tool; the other tokens open their own sets. */
  token: string;
  /** One token for each mandate, by its name. */
  strategyTokens?: Record<string, string>;
  readToken?: string;
  host: string;
  port: number;
  allowedHosts?: string[];
  maxSessions?: number;
  idleMs?: number;
  drainMs?: number | undefined;
  paymentDrainMs?: number | undefined;
  /** Shared with the rest of the process; one of its own if absent. */
  activity?: Activity;
};

type Session = { scope: Scope; server: McpServer; transport: WebStandardStreamableHTTPServerTransport; active: number; seenAt: number };

function secretIfPresent(name: string): string | undefined {
  try {
    return readFileSync(`/run/secrets/${name}`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const STRATEGY_SECRET = "mcp_strategy_";

function listSecretFiles(): string[] {
  try {
    return readdirSync("/run/secrets");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

const tokenOf = (raw: string): string => {
  const token = raw.trim();
  if (!token) throw new Error("empty token");
  return token;
};

export function httpOptions(
  env: NodeJS.ProcessEnv,
  readToken = () => readFileSync("/run/secrets/mcp_auth_token", "utf8"),
  readOptionalToken: (name: string) => string | undefined = secretIfPresent,
  listSecrets: () => string[] = listSecretFiles,
): Pick<HttpOptions, "token" | "strategyTokens" | "readToken" | "host" | "port" | "allowedHosts"> | undefined {
  const transport = env.MCP_TRANSPORT || "stdio";
  if (transport === "stdio") return undefined;
  if (transport !== "http") throw new Error("unknown transport");
  const token = tokenOf(readToken());
  const optional = (file: string) => {
    const raw = readOptionalToken(file);
    return raw === undefined ? undefined : tokenOf(raw);
  };
  const read = optional("mcp_read_token");
  const strategies = listSecrets().filter(file => file.startsWith(STRATEGY_SECRET)).flatMap(file => {
    const name = file.slice(STRATEGY_SECRET.length);
    if (!NAME.test(name)) throw new Error("invalid mandate name in a token file");
    const found = optional(file);
    return found === undefined ? [] : [[name, found] as const];
  });
  const allowedHosts = env.MCP_ALLOWED_HOSTS?.split(",").map(host => host.trim().toLowerCase()).filter(Boolean);
  return {
    token, ...(strategies.length ? { strategyTokens: Object.fromEntries(strategies) } : {}), ...(read ? { readToken: read } : {}),
    host: env.MCP_HTTP_HOST || "127.0.0.1", port: PORT, ...(allowedHosts?.length ? { allowedHosts } : {}),
  };
}

const digest = (value: string) => createHash("sha256").update(value).digest();
const refuse = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status, headers });
// Error details can quote a request body, so none are written.
const report = () => console.error("MCP transport error");

function bearers(options: HttpOptions): { scope: Scope; expected: Buffer }[] {
  const named: [Scope, string | undefined][] = [["full", options.token], ["read", options.readToken],
    ...Object.entries(options.strategyTokens ?? {}).map(([name, token]): [Scope, string] => [`strategy:${name}`, token])];
  const tokens = named.filter((entry): entry is [Scope, string] => entry[1] !== undefined);
  if (tokens.some(([, token]) => !token)) throw new Error("A token is required.");
  if (new Set(tokens.map(([, token]) => token)).size !== tokens.length) throw new Error("Tokens must differ.");
  return tokens.map(([scope, token]) => ({ scope, expected: digest(`Bearer ${token}`) }));
}

function loopbackOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK.has(url.hostname);
}

/** `close` resolves false if work was still running when its limit passed. */
export async function startHttp(options: HttpOptions): Promise<{ port: number; close: () => Promise<boolean> }> {
  const accepted = bearers(options);
  const { maxSessions = 16, idleMs = 30 * 60_000, drainMs, paymentDrainMs, activity = new Activity() } = options;
  const sessions = new Map<string, Session>();
  let opening = 0;
  let responses = 0;
  let allowedHosts = new Set(options.allowedHosts);
  let closing: Promise<boolean> | undefined;

  const modern = new Map(accepted.map(({ scope }) => [scope, createMcpHandler(() => options.createServer(activity, scope), {
    legacy: "reject", onerror: report, maxRequestBodySize: MAX_BODY_BYTES, maxSubscriptions: maxSessions,
  })]));

  // Every digest is compared, so the time does not show which token matched.
  function scopeOf(authorization: string): Scope | undefined {
    const given = digest(authorization);
    return accepted.filter(({ expected }) => timingSafeEqual(given, expected))[0]?.scope;
  }

  async function open(request: Request, scope: Scope): Promise<Response> {
    if (sessions.size + opening >= maxSessions) return refuse(503, "Too many open sessions.");
    opening++;
    let reserved = true;
    const release = () => {
      if (reserved) opening--;
      reserved = false;
    };
    try {
      const server = options.createServer(activity, scope);
      const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        maxRequestBodySize: MAX_BODY_BYTES,
        onsessioninitialized: id => {
          release();
          sessions.set(id, { scope, server, transport, active: 0, seenAt: Date.now() });
        },
      });
      server.server.onerror = report;
      server.server.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      const response = await transport.handleRequest(request);
      if (!transport.sessionId) await server.close();
      return response;
    } finally {
      release();
    }
  }

  async function sessionRequest(request: Request, scope: Scope): Promise<Response> {
    const id = request.headers.get("mcp-session-id");
    if (id !== null) {
      const session = sessions.get(id);
      if (session?.scope !== scope) return refuse(404, "Session not found.");
      session.seenAt = Date.now();
      return session.transport.handleRequest(request);
    }
    if (request.method !== "POST" || !isInitializeRequest(await request.clone().json().catch(() => undefined))) {
      return refuse(400, "Mcp-Session-Id is required.");
    }
    return open(request, scope);
  }

  async function route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" && request.method === "GET") return new Response(null, { status: closing ? 503 : 200 });
    if (!allowedHosts.has(request.headers.get("host")?.toLowerCase() ?? "")) return refuse(403, "Host is not allowed.");
    const origin = request.headers.get("origin");
    if (origin !== null && !loopbackOrigin(origin)) return refuse(403, "Origin is not allowed.");
    if (pathname !== "/mcp") return refuse(404, "Not found.");
    const scope = scopeOf(request.headers.get("authorization") ?? "");
    if (!scope) {
      return refuse(401, "Unauthorized.", { "www-authenticate": "Bearer" });
    }
    if (!["GET", "POST", "DELETE"].includes(request.method)) return refuse(405, "Method not allowed.", { allow: "GET, POST, DELETE" });
    if (closing) return refuse(503, "Server is shutting down.", { connection: "close" });
    return await isLegacyRequest(request, undefined, { maxRequestBodySize: MAX_BODY_BYTES })
      ? sessionRequest(request, scope)
      : modern.get(scope)!.fetch(request);
  }

  const handle = toNodeHandler({ fetch: route }, { maxRequestBodySize: MAX_BODY_BYTES, onerror: report });
  const listener = createNodeServer((req, res) => {
    if (req.method === "GET") {
      // Node holds the headers until the first write, which an event stream may not do for long.
      const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => typeof res;
      res.writeHead = (...args: unknown[]) => {
        writeHead(...args).flushHeaders();
        return res;
      };
    } else {
      // A GET stream stays open until its session closes, so only other requests count as work.
      const id = req.headers["mcp-session-id"];
      const session = typeof id === "string" ? sessions.get(id) : undefined;
      responses++;
      if (session) session.active++;
      res.once("close", () => {
        responses--;
        if (!session) return;
        session.active--;
        session.seenAt = Date.now();
      });
    }
    // The adapter types do not allow for exactOptionalPropertyTypes.
    handle(req as Parameters<typeof handle>[0], res).catch(() => {
      report();
      res.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(options.port, options.host, resolve);
  });
  const { port } = listener.address() as AddressInfo;
  if (!options.allowedHosts) allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const sweep = setInterval(() => {
    for (const session of sessions.values()) {
      if (!session.active && Date.now() - session.seenAt >= idleMs) session.server.close().catch(report);
    }
  }, Math.min(idleMs / 2, 60_000));
  sweep.unref();

  async function shutdown(): Promise<boolean> {
    clearInterval(sweep);
    const stopped = new Promise<void>(resolve => listener.close(() => resolve()));
    // Let `closing` be set before the first check of a new request.
    await Promise.resolve();
    activity.stop();
    const drained = await activity.drain({ drainMs, paymentDrainMs }, () => responses > 0);
    await Promise.all([...modern.values()].map(handler => handler.close()));
    await Promise.all([...sessions.values()].map(session => session.server.close()));
    listener.closeAllConnections();
    await stopped;
    return drained;
  }

  return { port, close: () => closing ??= shutdown() };
}
