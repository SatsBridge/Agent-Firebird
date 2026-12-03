# Learnings

## 2026-12-03 — Initial stack
- phoenixd >= 0.9.1 reads its API passwords from files (`--http-password-file`).
  No entrypoint script is needed to write `phoenix.conf`.
- Compose secrets with `environment:` fail on a service with `read_only: true`
  ("`file` is the sole supported option"). Use `file:` secrets.
- The Helios 0.12.1 release binary needs glibc 2.39: Debian trixie, not bookworm.
- Helios 0.12.1 CLI: with no `--consensus-rpc`, config parsing fails
  (`found option, expected ... URL`). Always set it.
- Sepolia is on Gloas. Helios "latest" lags about 50 s. Public endpoints
  differ: Tenderly + Nimbus worked; publicnode and lodestar-chainsafe did not.
- NixOS host has no `/bin/bash`. Host scripts use `#!/usr/bin/env bash`.
  Scripts that run only in Debian images may use `/bin/bash`.
- actionlint parses a comment that starts with `# shellcheck` in a `run:`
  block as a ShellCheck directive.
