// Entry point of the desktop bundle: finds docker and hands its own stdio to
// the bridge inside the running mcp container.
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { posix, win32 } = require("node:path");

const CONTAINER = "agent-firebird-mcp-1";

// Where docker lives when a desktop application gets a bare PATH.
const USUAL_DIRECTORIES = [
  "/usr/local/bin",
  "/opt/homebrew/bin",
  "/usr/bin",
  "/Applications/Docker.app/Contents/Resources/bin",
  "C:\\Program Files\\Docker\\Docker\\resources\\bin",
];

const findDocker = (pathValue, platform, exists) => {
  const path = platform === "win32" ? win32 : posix;
  const name = platform === "win32" ? "docker.exe" : "docker";

  return [...pathValue.split(path.delimiter), ...USUAL_DIRECTORIES]
    .filter((directory) => path.isAbsolute(directory))
    .map((directory) => path.join(directory, name))
    .find((candidate) => exists(candidate));
};

const fail = (message) => {
  process.stderr.write(`firebird: ${message}\n`);
  process.exitCode = 1;
};

const main = () => {
  const docker = findDocker(process.env.PATH ?? "", process.platform, existsSync);

  if (docker === undefined) {
    fail("docker was not found; install Docker and run scripts/setup-mcp.sh");
    return;
  }

  const inspect = spawnSync(docker, ["inspect", "-f", "{{.State.Running}}", CONTAINER], { encoding: "utf8" });

  if (inspect.status !== 0 || inspect.stdout.trim() !== "true") {
    fail(
      `container ${CONTAINER} was not found or is not running. Start Docker and run scripts/setup-mcp.sh in the repository. ` +
        "A stack under another Docker daemon (setup run from WSL, another docker context) is not visible from here.",
    );
    return;
  }

  const bridge = spawn(docker, ["exec", "-i", CONTAINER, "node", "dist/bridge.js"], { stdio: "inherit" });

  bridge.on("error", (error) => fail(`cannot start docker: ${error.message}`));
  bridge.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
};

module.exports = { findDocker };

if (require.main === module) {
  main();
}
