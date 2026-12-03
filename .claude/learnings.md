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

## 2026-12-03 — Second review against satsbridge-mcp e3a799d
- Compare against the reference's current HEAD, not the audited commit:
  12 later commits held the instance-name fix (`sepolia` = testnet3).
- phoenixd 0.9.3 `GET /payments/incoming/{hash}`: unknown hash is 404
  "Not found"; unpaid gives `isPaid:false`, `isExpired`, `expiresAt`.
- NixOS lint: `nix shell nixpkgs#{shellcheck,yamllint,actionlint,gitleaks}`
  works; nixpkgs hadolint fails to build (spdx/Cabal). Use the
  `hadolint/hadolint` image with `-v .hadolint.yaml:/.config/hadolint.yaml`.
- Smoke beside the live stack: set `PHOENIXD_LISTEN_PORT`/`HELIOS_LISTEN_PORT`
  to free ports with `-p <name>-smoke`, else the published ports collide.
- A vault backend that is unreachable makes `vault_status` wait for the 75 s
  login timeout. Give stdio smoke drivers a timeout above that.

## 2026-12-03 — phoenixd-mcp-server feature port
- Read phoenixd's own `Api.kt`/`JsonSerializers.kt` at the pinned tag
  (`gh api repos/ACINQ/phoenixd/contents/...?ref=v0.9.3`) before you add a
  tool: `sendtoaddress`/`bumpfee` answer HTTP 200 text, and description max
  is 128. The reference MCP did not show either.
- An exploratory curl to a pay endpoint pays when it works. Do diagnostics of
  spend endpoints with the smallest amount and one call, not two variants.
- First `paylnaddress` from a container can fail once (resolution); later
  calls pass. Treat as unknown, reconcile with list_outgoing, then rerun.
