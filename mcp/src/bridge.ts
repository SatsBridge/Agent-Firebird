// Stdio front end of the HTTP endpoint, for clients that start a command.
// It holds no wallet state. A request that may have run is never sent again.
import { readFileSync, realpathSync } from "node:fs";
import { request, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const PORT = 8790;
const TOKEN_FILE = "/run/secrets/mcp_auth_token";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const NOT_SENT = "The MCP service is not reachable; the request was not sent.";
const SESSION_LOST = "The session was lost and could not be opened again; the request was not run.";
const UNKNOWN_OUTCOME = "Outcome unknown: the request was sent but no response arrived. Check the state before repeating a payment or a commit.";
/** Methods whose Mcp-Name header repeats one of the params. */
const NAMED_BY: Record<string, string> = { "prompts/get": "name", "resources/read": "uri", "tools/call": "name" };

type Json = Record<string, unknown>;
type Id = string | number | null;
export type Sink = { emit: (message: Json) => void; warn: (text: string) => void };

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isRpc = (value: unknown): value is Json =>
  isObject(value) && value.jsonrpc === "2.0" && (typeof value.method === "string" || "result" in value || "error" in value);
function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
const failure = (id: Id, code: number, message: string): Json => ({ jsonrpc: "2.0", id, error: { code, message } });
const errorText = (message: Json) => (isObject(message.error) && typeof message.error.message === "string" ? message.error.message : "no reason given");
const idOf = (value: unknown): Id | undefined => (typeof value === "string" || typeof value === "number" || value === null ? value : undefined);

/** Splits on "\n" only: readline also splits on U+2028, which JSON allows inside a string. */
function lines(onLine: (line: string) => void) {
  let rest = "";
  return (chunk: string) => {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop()!;
    for (const part of parts) onLine(part.replace(/\r$/, ""));
  };
}
/** The data of each server-sent event, as it completes. */
function events(onData: (data: string) => void) {
  let data: string[] = [];
  return lines(line => {
    if (line.startsWith("data:")) data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
    else if (line === "" && data.length) {
      onData(data.join("\n"));
      data = [];
    }
  });
}
const headerValue = (value: string) =>
  /^[\x20-\x7e]*$/.test(value) && value === value.trim() && !value.startsWith("=?base64?") ? value : `=?base64?${Buffer.from(value).toString("base64")}?=`;
/** Headers that revision 2026-07-28 requires of a message that declares it. */
function envelopeHeaders({ method, params }: Json): OutgoingHttpHeaders | undefined {
  if (typeof method !== "string" || !isObject(params) || !isObject(params._meta)) return undefined;
  const version = params._meta[VERSION_KEY];
  if (typeof version !== "string") return undefined;
  const name = params[NAMED_BY[method] ?? ""];
  return { "mcp-method": headerValue(method), "mcp-protocol-version": headerValue(version), ...(typeof name === "string" ? { "mcp-name": headerValue(name) } : {}) };
}

export function createBridge(port: number, token: string, sink: Sink) {
  const open = new Set<AbortController>();
  const cancellable = new Map<Id, AbortController>();
  let session: string | undefined;
  let version: string | undefined;
  let opening: Json | undefined;
  let renewal: Promise<boolean> | undefined;

  const target = (method: string, headers: OutgoingHttpHeaders) => ({
    agent: false, host: "127.0.0.1", port, path: "/mcp", method,
    headers: { accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...headers },
  });
  const sessionHeaders = (): OutgoingHttpHeaders => ({
    ...(session ? { "mcp-session-id": session } : {}), ...(version ? { "mcp-protocol-version": version } : {}),
  });

  function forward(message: Json, own: Sink = sink, retried = false): Promise<void> {
    const { method } = message;
    const id = idOf(message.id);
    const expectsAnswer = typeof method === "string" && id !== undefined;
    const declared = envelopeHeaders(message);
    const headers = declared ?? (method === "initialize" ? {} : sessionHeaders());
    const used = headers["mcp-session-id"];
    if (method === "initialize") opening = message;
    const abandon = new AbortController();
    return new Promise<void>(resolve => {
      let outgoing: ClientRequest;
      let connected = false;
      let settled = false;
      const finish = () => {
        settled = true;
        open.delete(abandon);
        if (id !== undefined && cancellable.get(id) === abandon) cancellable.delete(id);
        resolve();
      };
      abandon.signal.addEventListener("abort", finish);
      const fail = (text: string) => {
        if (settled) return;
        finish();
        if (expectsAnswer) own.emit(failure(id, -32000, text));
        else own.warn(text);
      };
      const deliver = (received: Json) => {
        if (settled) return;
        const isResponse = typeof received.method !== "string";
        if (!expectsAnswer) {
          if (isResponse) own.warn(`The server rejected a notification: ${errorText(received)}`);
        } else if (!isResponse) own.emit(received);
        else {
          const answer = received.id === null ? { ...received, id } : received;
          if (answer.id === id) {
            finish();
            if (method === "initialize" && isObject(answer.result) && typeof answer.result.protocolVersion === "string") version = answer.result.protocolVersion;
          }
          own.emit(answer);
        }
      };
      const receive = (response: IncomingMessage) => {
        const status = response.statusCode!;
        // The server refuses an unknown session before it runs anything, so one repeat is safe.
        if (status === 404 && used && !retried) {
          response.resume();
          open.delete(abandon);
          void renew(String(used)).then(renewed => {
            if (settled) return;
            if (!renewed) return fail(SESSION_LOST);
            finish();
            return forward(message, own, true);
          });
          return;
        }
        if (method === "initialize") session = response.headers["mcp-session-id"] as string | undefined;
        const isStream = (response.headers["content-type"] ?? "").includes("text/event-stream");
        let body = "";
        const split = events(data => {
          const found = parse(data);
          if (isRpc(found)) deliver(found);
        });
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          if (isStream) split(chunk);
          else body += chunk;
        });
        response.on("error", () => fail(UNKNOWN_OUTCOME));
        response.on("close", () => {
          const whole = isStream ? undefined : parse(body);
          if (response.complete && isRpc(whole)) deliver(whole);
          if (status < 200 || status >= 300) fail(`The server answered HTTP ${status}.`);
          else if (expectsAnswer || !response.complete) fail(UNKNOWN_OUTCOME);
          else finish();
        });
      };
      const body = JSON.stringify(message);
      open.add(abandon);
      if (expectsAnswer) cancellable.set(id, abandon);
      try {
        outgoing = request({ ...target("POST", { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers }), signal: abandon.signal }, receive);
      } catch {
        fail(NOT_SENT);
        return;
      }
      outgoing.on("socket", socket => socket.once("connect", () => { connected = true; }));
      outgoing.on("error", () => fail(connected ? UNKNOWN_OUTCOME : NOT_SENT));
      outgoing.end(body);
    });
  }

  /** Opens a new session in place of a lost one. Requests that lost the same one share it. */
  function renew(lost: string): Promise<boolean> {
    if (session && session !== lost) return Promise.resolve(true);
    return renewal ??= (async () => {
      if (!opening) return false;
      session = undefined;
      const silent: Sink = { emit: () => {}, warn: sink.warn };
      await forward(opening, silent);
      if (!session) return false;
      await forward({ jsonrpc: "2.0", method: "notifications/initialized" }, silent, true);
      return true;
    })().finally(() => { renewal = undefined; });
  }

  return {
    handle(line: string): void {
      if (!line.trim()) return;
      const message = parse(line);
      if (!isObject(message)) {
        sink.emit(message === undefined ? failure(null, -32700, "Parse error.") : failure(null, -32600, "Expected one JSON-RPC message."));
        return;
      }
      if (message.method === "notifications/cancelled" && isObject(message.params)) cancellable.get(idOf(message.params.requestId) ?? null)?.abort();
      void forward(message);
    },
    /** Abandons open requests and ends the session, so that it does not hold a place on the server. */
    async close(): Promise<void> {
      for (const exchange of [...open]) exchange.abort();
      if (!session) return;
      const ending = request({ ...target("DELETE", sessionHeaders()), signal: AbortSignal.timeout(2000) });
      session = undefined;
      await new Promise<void>(resolve => {
        ending.on("response", response => response.resume().on("close", resolve));
        ending.on("error", () => resolve());
        ending.end();
      });
    },
  };
}

export function serve(port: number, token: string, io: { input: Readable; output: Writable; errors: Writable }): void {
  const bridge = createBridge(port, token, {
    emit: message => { io.output.write(`${JSON.stringify(message)}\n`); },
    warn: text => { io.errors.write(`${text}\n`); },
  });
  const stop = () => {
    void bridge.close();
    io.input.destroy();
  };
  io.output.on("error", stop);
  io.input.setEncoding("utf8");
  io.input.on("data", lines(bridge.handle));
  io.input.on("end", stop);
}

/** One handshake: how many tools the server lists. */
export async function check(port: number, token: string): Promise<string> {
  const waiting: ((message: Json) => void)[] = [];
  const bridge = createBridge(port, token, { emit: message => { if (!message.method) waiting.shift()?.(message); }, warn: () => {} });
  const ask = (id: number, method: string, params: Json) => new Promise<Json>((resolve, reject) => {
    waiting.push(message => isObject(message.result) ? resolve(message.result) : reject(new Error(`${method} failed: ${errorText(message)}`)));
    bridge.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
  try {
    await ask(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "bridge-check", version: "1" } });
    bridge.handle(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    const { tools } = await ask(2, "tools/list", {});
    return `ok: ${(tools as unknown[]).length} tools`;
  } finally {
    await bridge.close();
  }
}

export function settings(env: NodeJS.ProcessEnv, read = (path: string) => readFileSync(path, "utf8")) {
  const token = read(env.MCP_TOKEN_FILE || TOKEN_FILE).trim();
  if (!token) throw new Error("The token file is empty.");
  const port = Number(env.MCP_PORT || PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("MCP_PORT must be a port number.");
  return { port, token };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { port, token } = settings(process.env);
    if (process.argv.includes("--check")) console.log(await check(port, token));
    else serve(port, token, { input: process.stdin, output: process.stdout, errors: process.stderr });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "unknown error");
    process.exitCode = 1;
  }
}
