import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classify } from "../dist/client-config.js";

const CONTAINER = "agent-firebird-mcp-1";
const ARGS = ["exec", "-i", CONTAINER, "node", "dist/bridge.js"];
const ours = { args: ARGS, command: "docker", timeout: 600_000 };
const json = entry => JSON.stringify({ mcpServers: { firebird: entry } });
const stdio = { args: ARGS, command: "docker", env: null, type: "stdio" };
const codex = (transport, timeout = 600) => JSON.stringify({ name: "firebird", tool_timeout_sec: timeout, transport });

const FORMATS = [
  ["claude", json({ ...ours, type: "stdio" }), json({ ...ours, args: ["x"], type: "stdio" }), JSON.stringify({ mcpServers: { other: ours } })],
  ["qwen", json(ours), json({ ...ours, command: "node" }), JSON.stringify({ theme: "dark" })],
  ["codex", codex(stdio), codex({ ...stdio, args: ["x"] }), JSON.stringify({ name: "firebird" })],
];

for (const [client, same, other, unrelated] of FORMATS) test(`the ${client} formats are recognised`, () => {
  const state = input => classify(client, input, CONTAINER).state;
  assert.deepEqual([state(same), state(other), state(unrelated), state("  ")], ["same", "different", "absent", "absent"]);
  assert.equal(classify(client, same, "other-mcp-1").state, "different");
});

test("a short or missing tool timeout is a different entry", () => {
  for (const [client, input] of [["claude", json({ ...ours, timeout: 60_000 })], ["qwen", json({ args: ARGS, command: "docker" })],
    ["codex", codex(stdio, 60)], ["codex", codex(stdio, null)]]) assert.equal(classify(client, input, CONTAINER).state, "different", input);
});

test("a different entry is shown without its secrets", () => {
  const cases = [
    ["claude", json({ headers: { Authorization: "Bearer SECRET" }, type: "http", url: "http://user:SECRET@127.0.0.1:8790/mcp?token=SECRET#SECRET" })],
    ["qwen", json({ args: ["--token", "SECRET"], command: "/opt/SECRET/npx", env: { TOKEN: "SECRET" }, httpUrl: "SECRET" })],
    ["codex", codex({ bearer_token_env_var: "TOKEN_NAME", http_headers: { authorization: "SECRET" }, env_vars: ["TOKEN"], type: "streamable_http", url: "http://127.0.0.1:8790/mcp?token=SECRET" })],
  ];
  for (const [client, input] of cases) {
    const { state, details } = classify(client, input, CONTAINER);
    assert.equal(state, "different");
    assert.ok(!details.join("\n").includes("SECRET"), details.join("\n"));
    assert.match(details.join("\n"), /\*\*\*/);
  }
});

test("local entries that shadow the user one are named", () => {
  const input = JSON.stringify({ mcpServers: { firebird: { ...ours, type: "stdio" } },
    projects: { "/a": { mcpServers: { firebird: { type: "http" } } }, "/b": { mcpServers: {} } } });
  assert.deepEqual(classify("claude", input, CONTAINER).shadows, ["/a"]);
});

test("an unreadable configuration is refused without quoting it", () => {
  for (const input of ["{ SECRET", '"SECRET"']) assert.throws(() => classify("claude", input, CONTAINER), /^Error: cannot parse the claude configuration$/);
});

test("the command prints the verdict of its input", () => {
  const run = (args, input) => spawnSync(process.execPath, [fileURLToPath(new URL("../dist/client-config.js", import.meta.url)), ...args], { input, encoding: "utf8" });
  const shown = run(["claude", CONTAINER], JSON.stringify({ mcpServers: { firebird: { type: "http" } }, projects: { "/a": { mcpServers: { firebird: {} } } } }));
  assert.deepEqual([shown.status, shown.stdout], [0, "different\ndetail: type: http\ndetail: tool timeout: not set\nshadow: /a\n"]);
  const bad = run(["vim", CONTAINER], "");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage/);
});
