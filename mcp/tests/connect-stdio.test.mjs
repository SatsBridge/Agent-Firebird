// scripts/connect-stdio.sh against fake docker and client commands. Needs bash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/connect-stdio.sh", import.meta.url));
const skip = !(existsSync(SCRIPT) && existsSync("/bin/bash")) && "needs bash and the repository scripts";
const CONTAINER = "agent-firebird-mcp-1";
const BRIDGE = `docker exec -i ${CONTAINER} node dist/bridge.js`;
const ENTRY = `{"type":"stdio","command":"docker","args":["exec","-i","${CONTAINER}","node","dist/bridge.js"],"timeout":600000}`;
const CLASSIFY = fileURLToPath(new URL("../dist/client-config.js", import.meta.url));
const SERVER = `{"command":"docker","args":["exec","-i","${CONTAINER}","node","dist/bridge.js"],"timeout":600000}`;
const HTTP = JSON.stringify({ mcpServers: { firebird: { type: "http", url: "http://127.0.0.1:8790/mcp", headers: { Authorization: "Bearer SECRET" } } } });

const STUBS = {
  docker: `case $1 in
  inspect) case "$*" in *State.Running*) echo "\${FAKE_RUNNING:-true}" ;; *) echo image ;; esac ;;
  run) while [ "$1" != dist/client-config.js ]; do shift; done; shift; exec "${process.execPath}" "${CLASSIFY}" "$@" ;;
  exec) [ -z "$FAKE_CHECK_FAILS" ] || exit 1; echo "ok: 25 tools" ;;
esac`,
  claude: `file="$HOME/.claude.json"
case $2 in add-json) printf '{"mcpServers":{"firebird":%s}}' "$6" > "$file" ;; remove) rm -f "$file" ;; esac`,
  qwen: `file="$HOME/.qwen/settings.json"
case $2 in add) mkdir -p "$HOME/.qwen"; printf '{"mcpServers":{"firebird":%s}}' '${SERVER}' > "$file" ;; remove) rm -f "$file" ;; esac`,
  codex: `file="$HOME/.codex/config.toml"
case $2 in
  get) [ -f "$file" ] || { echo "Error: No MCP server named 'firebird' found." >&2; exit 1; }
    timeout=null; grep -q '^tool_timeout_sec = 600$' "$file" && timeout=600.0
    printf '{"transport":{"type":"stdio","command":"docker","args":["exec","-i","${CONTAINER}","node","dist/bridge.js"]},"tool_timeout_sec":%s}' "$timeout" ;;
  add) mkdir -p "$HOME/.codex"; printf '[mcp_servers.firebird]\\ncommand = "docker"\\n\\n[other]\\n' > "$file" ;;
  remove) rm -f "$file" ;;
esac`,
};

async function box(t) {
  const root = await mkdtemp(`${tmpdir()}/firebird-connect-`);
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["bin", "home", "scripts"]) await mkdir(`${root}/${dir}`);
  await copyFile(SCRIPT, `${root}/scripts/connect-stdio.sh`);
  const stub = async (name, body) => {
    await writeFile(`${root}/bin/${name}`, `#!/bin/sh\necho "${name} $*" >> "$CALLS"\n${body}\n`);
    await chmod(`${root}/bin/${name}`, 0o755);
  };
  for (const [name, body] of Object.entries(STUBS)) await stub(name, body);
  const run = (target, env = {}, input = "") => new Promise(resolve => {
    const child = spawn("/bin/bash", [`${root}/scripts/connect-stdio.sh`, target], {
      env: { CALLS: `${root}/calls`, HOME: `${root}/home`, PATH: `${root}/bin:/usr/bin:/bin`, ...env } });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
  const calls = async () => (await readFile(`${root}/calls`, "utf8").catch(() => "")).split("\n").filter(Boolean);
  const changes = async () => (await calls()).filter(call => /^(claude|codex|qwen) mcp (?!get)/.test(call));
  return { root, run, calls, changes, stub };
}

test("each client is registered once, with a long tool timeout, and the exchange is checked", { skip }, async t => {
  const expected = {
    claude: `claude mcp add-json -s user firebird ${ENTRY}`,
    codex: `codex mcp add firebird -- ${BRIDGE}`,
    qwen: `qwen mcp add -s user --timeout 600000 firebird docker -- exec -i ${CONTAINER} node dist/bridge.js`,
  };
  for (const [client, added] of Object.entries(expected)) {
    const { root, run, calls, changes } = await box(t);
    const first = await run(client);
    assert.deepEqual([first.code, first.stderr], [0, ""]);
    assert.match(first.stdout, /ok: 25 tools/);
    assert.equal((await calls()).at(-1), `docker exec ${CONTAINER} node dist/bridge.js --check`);
    assert.match((await run(client)).stdout, /already connected/);
    assert.deepEqual(await changes(), [added]);
    if (client === "codex") assert.equal(await readFile(`${root}/home/.codex/config.toml`, "utf8"),
      '[mcp_servers.firebird]\ntool_timeout_sec = 600\ncommand = "docker"\n\n[other]\n');
  }
});

test("another entry is replaced only after a yes, and its token is not shown", { skip }, async t => {
  const { root, run, changes } = await box(t);
  await writeFile(`${root}/home/.claude.json`, HTTP);
  for (const input of ["", "n\n"]) {
    const kept = await run("claude", {}, input);
    assert.match(kept.stdout, /Replace\? \[y\/N\]/);
    assert.ok(!(kept.stdout + kept.stderr).includes("SECRET"));
  }
  assert.deepEqual(await changes(), []);
  assert.equal((await run("claude", {}, "y\n")).code, 0);
  assert.deepEqual(await changes(), ["claude mcp remove -s user firebird", `claude mcp add-json -s user firebird ${ENTRY}`]);
});

test("a stopped container, a failed exchange and an unreadable configuration fail", { skip }, async t => {
  const { root, run, changes } = await box(t);
  const stopped = await run("claude", { FAKE_RUNNING: "false" });
  assert.equal(stopped.code, 1);
  assert.match(stopped.stderr, /setup-mcp\.sh/);
  await writeFile(`${root}/home/.claude.json`, "{ SECRET");
  const unreadable = await run("claude");
  assert.equal(unreadable.code, 1);
  assert.ok(!(unreadable.stdout + unreadable.stderr).includes("SECRET"));
  assert.deepEqual(await changes(), []);
  await rm(`${root}/home/.claude.json`);
  assert.equal((await run("claude", { FAKE_CHECK_FAILS: "1" })).code, 1);
  assert.equal((await run("doctor", { FAKE_CHECK_FAILS: "1" })).code, 1);
  assert.equal((await run("vim")).code, 1);
});

test("desktop prints a fragment; doctor reports every client and shadowing entries", { skip }, async t => {
  const { root, run, stub } = await box(t);
  const desktop = await run("desktop");
  assert.deepEqual(JSON.parse(desktop.stdout), { mcpServers: { firebird: { command: `${root}/bin/docker`, args: ["exec", "-i", CONTAINER, "node", "dist/bridge.js"] } } });
  assert.match(desktop.stderr, /build-mcpb\.sh/);
  await writeFile(`${root}/home/.claude.json`, JSON.stringify({ mcpServers: { firebird: JSON.parse(ENTRY) }, projects: { "/work/here": { mcpServers: { firebird: {} } } } }));
  await mkdir(`${root}/home/.qwen`);
  await writeFile(`${root}/home/.qwen/settings.json`, HTTP);
  await stub("codex", "echo broken >&2; exit 2");
  const { code, stdout } = await run("doctor");
  assert.equal(code, 0);
  for (const line of [/claude: connected/, /qwen: differs/, /codex: unreadable configuration/, /\/work\/here/, /claude mcp remove firebird -s local/]) assert.match(stdout, line);
});
