// scripts/strategy-tick.sh against the real HTTP server. Needs bash and curl.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startHttp } from "../dist/http.js";
import { createServer } from "../dist/server.js";
import { openGuard } from "./fixtures/policy.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/strategy-tick.sh", import.meta.url));
const skip = !(existsSync(SCRIPT) && existsSync("/bin/bash")) && "needs bash and the repository scripts";
const tickToken = "tick-token-0123456789";

async function box(t, dca) {
  const root = await mkdtemp(`${tmpdir()}/firebird-tick-`);
  await mkdir(`${root}/scripts`);
  await mkdir(`${root}/secrets`);
  await copyFile(SCRIPT, `${root}/scripts/strategy-tick.sh`);
  await chmod(`${root}/scripts/strategy-tick.sh`, 0o755);
  await writeFile(`${root}/secrets/mcp_tick_token`, `${tickToken}\n`);
  const server = await startHttp({ createServer: (activity, scope) => createServer({}, {}, openGuard, activity, scope, dca),
    token: "full-token-0123456789", tickToken, host: "127.0.0.1", port: 0, drainMs: 100 });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  return (env = {}) => promisify(execFile)(`${root}/scripts/strategy-tick.sh`, [], { env: { ...process.env, MCP_LISTEN_PORT: String(server.port), ...env } })
    .then(out => ({ code: 0, ...out }), error => error);
}

test("the script calls one tick with the tick token and prints the answer", { skip }, async t => {
  let ticks = 0;
  const run = await box(t, { tick: async () => ({ status: "skipped", reason: "too_early", settled: [], count: ++ticks }) });
  const result = await run();
  assert.equal(result.code, 0, result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.deepEqual(JSON.parse(answer.result.content[0].text), { status: "skipped", reason: "too_early", settled: [], count: 1 });
});

test("the script fails for a failed tick, a refused token and a closed port", { skip }, async t => {
  const run = await box(t, { tick: async () => { throw new Error("private"); } });
  const failed = await run();
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /"isError":true/);
  assert.doesNotMatch(`${failed.stdout}${failed.stderr}`, /private|tick-token/);
  const closed = await run({ MCP_LISTEN_PORT: "1" });
  assert.deepEqual([closed.code, /no answer/.test(closed.stderr)], [1, true]);
});

test("a wrong token is reported with its status", { skip }, async t => {
  const run = await box(t, { tick: async () => ({}) });
  const other = await startHttp({ createServer: () => ({}), token: "another-token-0123456789", host: "127.0.0.1", port: 0 });
  t.after(() => other.close());
  const refused = await run({ MCP_LISTEN_PORT: String(other.port) });
  assert.deepEqual([refused.code, /answered 401/.test(refused.stderr)], [1, true]);
});
