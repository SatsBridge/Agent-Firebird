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

## 2026-12-03 — Second LNURL vault review at e3a799d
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

## 2026-12-03 — Policy engine design
- "Embed PAG" = port the PAG model to TypeScript. The PAG binary gives no
  decision for MCP tools, and an MCP server must treat "no decision" as deny.
- Do not copy the reference's restore exclusion list: Firebird's agent causes
  `splice_out` (`pay_on_chain`) and `splice_cpfp` (`bump_fee`). Count them.
- Cross-process budget: keep settled holds for 24 h in the hold file. A history
  read before the lock can miss a payment that settles in between.
- Docs in this repo say "the LNURL vault reference", not the project name.
- MCP uses Helios only in `get_vault_balance` (finalized `eth_getBalance`).
  `deployed`, receipts and the on-chain Safe state come from the backend or are
  not read. The `eth-wallet` CLI already reads code, owners, threshold and
  receipts through Helios, so these calls work against Helios 0.12.1.
- Decision: "embed PAG" means the real PAG binary in the `mcp` image, as a fork
  (`SatsBridge/PolicyApprovalGate`, branch `firebird`, fetched at a pinned commit, as `phoenixd/Dockerfile` does)
  with an MCP analyzer. Upstream cannot do it: no MCP tools, defer = allow, RE2
  has no lookahead (no allowlists), no explicit allow, observe writes nothing.
- Found: `prepare_batch` accepts `to` = the Safe itself (enableModule, swapOwner).
  Backlog M4 (High).

## 2026-12-03 — phoenixd fork (SatsBridge/phoenixd, branch firebird)
- phoenixd version = `<project.version>-<git sha7>`, read by Gradle from
  `git rev-parse HEAD`. Keep `.git` in the build stage. `getinfo` then shows
  the fork commit, so no extra version marker is needed.
- Fetch a pinned commit with `git fetch --depth 1 origin <sha>` (GitHub allows
  it) and check `git rev-parse HEAD`. Gradle wrapper checks its own SHA-256.
- First Kotlin/Native build: 14.5 min on 4 cores. Cache mounts for
  `/root/.gradle` and `/root/.konan` make rebuilds fast.
- hadolint fails on `info` level by default: DL3066 for `USER phoenix`. Use
  the numeric `USER 1000:1000`.
- `gh repo clone` gives an HTTPS remote, and push fails (no helper). This host
  uses SSH: `git remote set-url origin git@github.com:<org>/<repo>.git`.

## 2026-12-04 - Policy engine rollout
- The `mcp` container root is read-only, `/tmp` too. Use `/dev/shm` for scratch
  files; `policygate evaluate --tool-input /dev/stdin` fails under
  `docker compose exec`.
- Paper trial without touching the running stack: a second Compose project with
  an extra file that mounts a `mode: paper` copy of `policygate.yaml` on
  `/etc/firebird/policygate.yaml`. Invoices to judge can come from any testnet3
  wallet.
- `backtest` counts a mode difference as a changed decision. To compare limits,
  keep the mode of the candidate equal to the recorded one.
- Tuning limits needs a log of normal sessions; a few smoke calls do not do it.
- `docker inspect` shows container arguments, including passwords passed there.
  Filter the format (`--format`) to the fields you need.

## 2026-12-04 - phoenixd fork bump (41596e0) and claude service
- lnurl2evm vault stream: open it with `?prepare=no` (as the MCP does), else
  the vault waits for a second signature after the login. In its events,
  `prepareLogin.counterpartyAddress` is the wallet's own owner address; the
  service owner is the other owner in `accAbstParams`. `saltNonce` and
  `threshold` come as BigInt JSON (`"0n"`).
- One seed in several phoenixd instances at once fights for the LSP
  connection. Comparison wallets with one seed run one after the other.
- The `firebird` branch includes upstream "Back to SNAPSHOT": the fork shows
  `0.9.4-SNAPSHOT-<sha7>`, the code is v0.9.3.
- A root container that writes into a host bind dir leaves root-owned files.
  Set owner and mode inside the container (seed backups).
- Claude Code 2.1.336 in a container: `/etc/claude-code/managed-mcp.json` with
  `headersHelper` works; `claude mcp list` checks the server without an
  Anthropic credential.
- A direct phoenixd payment that skips the MCP policy (after a policy refusal)
  is blocked by the auto-mode classifier. Ask the user; do not go around it.
- Local nix shellcheck is newer than the CI runner's (0.10): a function used
  only by `trap` is SC2329 locally, SC2317 in CI. Use an inline trap string,
  and lint with `koalaman/shellcheck:v0.10.0` too.

## 2026-12-04 — MCP server list of the claude service
- `/etc/claude-code/managed-mcp.json` gives exclusive control: `claude mcp add`
  stops with "enterprise MCP configuration is active". Change the list on the
  host (Compose `configs:` mount), not in the console.
- `headersHelper` gets `CLAUDE_CODE_MCP_SERVER_NAME`, so one helper serves
  many servers. A helper that fails makes Claude Code try OAuth: the error is
  "Dynamic Client Registration rejected", not the helper's message.
- Local hadolint v2.12.0 gives DL3006 on `FROM ${ARG}`; v2.14+ (CI: v2.15.1)
  does not. Use `ghcr.io/hadolint/hadolint:v2.14.0` or newer.

## 2026-12-04 — deploy_vault (prepare, judge, sign and pay in one call)
- A new spend tool needs a policygate fork change: `requiredKinds` refuses an
  unknown tool of kind `spend`. Change fork + bump `POLICYGATE_COMMIT` + the
  tool table in one release, or the old binary rejects the new policy file
  (`policy_error` stops every non-read tool).
- A spend whose fee is known only after prepare: prepare in the guard before
  `admit` (like `planSwap`), hand the key to the work as `context.batch`, and
  reuse the open operation so a retry or approval does not prepare twice.
- Fork tests run in the pinned `golang:1.26-alpine` image; it needs
  `apk add git` for `internal/gitpush`. Build `policygate` there and run the
  MCP binary tests with `POLICYGATE_BIN`.
- Local `mcp/node_modules` can lag the lockfile: run `npm ci --ignore-scripts`
  when `tsc` cannot find `yaml` or `@modelcontextprotocol/node`.
