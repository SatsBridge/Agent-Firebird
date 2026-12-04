# Agent-Firebird

Use case: building software. A testnet stack (phoenixd + Helios) for an
agent that pays over Lightning and verifies Ethereum state.
Evolving via .claude/learnings.md → .claude/rules/.

## Layout
- `docker-compose.yml`: phoenixd (testnet3, fork build), helios (Sepolia), Phoenixd MCP, Claude Code.
- `mcp/`: plain Phoenixd MCP: HTTP in Compose, stdio on request.
- `mcp/e2e/`: opt-in live payment tests against the test-only Phoenixd peer.
- `claude/`: Claude Code image for the `claude` service (profile `agent`),
  which reaches only `mcp`.
- `docs/`: security review and verification logs (with the hardening backlog);
  `testing.md` is the testing spec; `policy-engine-plan.md` (PAG fork in `mcp`) and
  `helios-verification-plan.md` are the approved plans.
- `phoenixd/`: image built from a pinned commit of the SatsBridge/phoenixd fork
  (branch `firebird`). Local clone: `../phoenixd/`. `phoenixd/compare/` +
  `scripts/compare-phoenixd.sh`: fork against stock check after each bump.
- `helios/`: image built from the pinned Helios release binary.
- `scripts/init-secrets.sh`: makes `./secrets/` (git-ignored).
- `scripts/setup-mcp.sh`, `scripts/connect-mcp.sh`: start `mcp`; register it in Claude Code.
- `.github/workflows/lint.yml`: the only CI job. Keep it cheap.

## Before you push
Run the same checks as CI: gitleaks, yamllint, actionlint, shellcheck,
hadolint, `docker compose --env-file .env.example config --quiet`.

## Subagents
`.claude/agents/` holds subagents from 0xfurai/claude-code-subagents
(MIT, commit 6b76c35, license in `LICENSE.claude-code-subagents`):
bash, docker, github-actions, nodejs, owasp-top10, rust, typescript.

## Related
Design background: `../deliverables/satsbridge-phoenixd-lightclient-review.md`
(in the parent workspace, not in this repository).
