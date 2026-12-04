import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../mcpb/server/launcher.cjs", import.meta.url));
const { findDocker } = createRequire(import.meta.url)(launcher);
const read = async name => JSON.parse(await readFile(new URL(`../${name}`, import.meta.url)));

test("docker is taken from PATH, then from the usual places", () => {
  const only = (...paths) => path => paths.includes(path);
  assert.equal(findDocker("/a:/b", "linux", only("/b/docker", "/usr/local/bin/docker")), "/b/docker");
  assert.equal(findDocker("/a", "darwin", only("/opt/homebrew/bin/docker")), "/opt/homebrew/bin/docker");
  assert.equal(findDocker("C:\\a;C:\\b", "win32", only("C:\\b\\docker.exe")), "C:\\b\\docker.exe");
  assert.equal(findDocker("", "linux", () => false), undefined);
});

test("the launcher hands its stdio to the bridge, or explains why it cannot", async t => {
  const dir = await mkdtemp(`${tmpdir()}/firebird-mcpb-`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(`${dir}/docker`, '#!/bin/sh\necho "$*" >> "$CALLS"\ncase $1 in\n  inspect) echo "${FAKE_RUNNING:-true}" ;;\n  exec) cat; exit "${FAKE_EXIT:-0}" ;;\nesac\n');
  await chmod(`${dir}/docker`, 0o755);
  const launch = (env, input = "") => new Promise(resolve => {
    const child = spawn(process.execPath, [launcher], { env: { CALLS: `${dir}/calls`, PATH: `${dir}:/usr/bin:/bin`, ...env } });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
  const input = '{"id":1,"text":"\u00e9"}\n';
  assert.deepEqual(await launch({}, input), { code: 0, stdout: input, stderr: "" });
  assert.deepEqual((await readFile(`${dir}/calls`, "utf8")).trim().split("\n"),
    ["inspect -f {{.State.Running}} agent-firebird-mcp-1", "exec -i agent-firebird-mcp-1 node dist/bridge.js"]);
  assert.equal((await launch({ FAKE_EXIT: "7" })).code, 7);
  const down = await launch({ FAKE_RUNNING: "false" });
  assert.equal(down.code, 1);
  assert.match(down.stderr, /agent-firebird-mcp-1.*scripts\/setup-mcp\.sh/s);
});

test("the manifest starts the launcher and carries the package version", async () => {
  const [manifest, { version }] = await Promise.all([read("mcpb/manifest.json"), read("package.json")]);
  assert.deepEqual([manifest.name, manifest.version, manifest.server.entry_point], ["firebird", version, "server/launcher.cjs"]);
  assert.equal(manifest.user_config, undefined);
});
