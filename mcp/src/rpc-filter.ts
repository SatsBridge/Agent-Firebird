// Temporary: Helios 0.12 rejects a zero blobGasUsed on non-blob receipts.
// The upstream URL may hold an API key: never log it.
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { pathToFileURL } from "node:url";

export interface RpcFilterOptions {
  timeoutMs?: number;
  maxRequestBytes?: number;
  log?: (line: string) => void;
}

function strip(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  let changed = false;
  const record = value as Record<string, unknown>;
  // Only receipts have cumulativeGasUsed.
  if (record["cumulativeGasUsed"] !== undefined && record["type"] !== "0x3" && record["blobGasUsed"] === "0x0") {
    delete record["blobGasUsed"];
    changed = true;
  }
  for (const child of Object.values(record)) changed = strip(child) || changed;
  return changed;
}

function filterReply(body: Buffer): Buffer | string {
  if (!body.includes('"blobGasUsed"')) return body;
  let reply: unknown;
  try {
    reply = JSON.parse(body.toString("utf8"));
  } catch {
    return body;
  }
  return strip(reply) ? JSON.stringify(reply) : body;
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  }
  return size <= limit ? Buffer.concat(chunks) : undefined;
}

export function createRpcFilter(upstream: string, options: RpcFilterOptions = {}): Server {
  const { timeoutMs = 30_000, maxRequestBytes = 5 * 1024 * 1024, log = console.error } = options;
  return createServer((request, response) => {
    const answer = (status: number, text: string): void => {
      response.writeHead(status, { "content-type": "text/plain" });
      response.end(`${text}\n`);
    };
    const forward = async (): Promise<void> => {
      if (request.method !== "POST") return answer(405, "POST only");
      const body = await readBody(request, maxRequestBytes);
      if (body === undefined) return answer(413, "request too large");
      const reply = await fetch(upstream, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new Uint8Array(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const payload = filterReply(Buffer.from(await reply.arrayBuffer()));
      const retryAfter = reply.headers.get("retry-after");
      response.writeHead(reply.status, {
        "content-type": reply.headers.get("content-type") ?? "application/json",
        ...(retryAfter === null ? {} : { "retry-after": retryAfter }),
      });
      response.end(payload);
    };
    forward().catch((error: unknown) => {
      // Name only: the message can quote the URL.
      log(`rpc-filter: upstream request failed (${error instanceof Error ? error.name : "unknown"})`);
      answer(502, "upstream request failed");
    });
  });
}

export async function readUpstream(file: string): Promise<string> {
  let value: string;
  try {
    value = (await readFile(file, "utf8")).trim();
  } catch {
    throw new Error("the execution RPC secret is not readable");
  }
  if (!/^https?:\/\//.test(value) || !URL.canParse(value)) {
    throw new Error("the execution RPC secret is not an http(s) URL");
  }
  return value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const upstream = await readUpstream(process.env["RPC_UPSTREAM_FILE"] || "/run/secrets/helios_execution_rpc");
    createRpcFilter(upstream).listen(Number(process.env["RPC_FILTER_PORT"] || 8546), "0.0.0.0");
  } catch (error) {
    console.error(`rpc-filter: ${error instanceof Error ? error.message : "failed to start"}`);
    process.exitCode = 1;
  }
}
