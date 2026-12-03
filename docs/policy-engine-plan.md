# Policy engine plan: PolicyApprovalGate in the MCP service

Date: 2026-12-03. Status: approved design, not started.
Revision 2: stage 1 adds PolicyApprovalGate itself to the `mcp` service
(revision 1 ported only its model to TypeScript).
Revision 3: stage 0 (HTTP transport) added before stage 1; stage 1 sections are now 5.x.

Inputs:

- [PolicyApprovalGate](https://github.com/nobuo-miura/PolicyApprovalGate) (PAG),
  nobuo-miura, MIT, commit `c5f994a`, Go 1.26.
- Fork: [SatsBridge/PolicyApprovalGate](https://github.com/SatsBridge/PolicyApprovalGate),
  public, `main` at `c5f994a` (checked 2026-12-03). Branch `firebird` does not exist yet (step 1.1).
- Firebird MCP at commit `5821b2d` (26 tools with the vault).
- The LNURL vault reference: `src/policy/spending.ts`, `restore.ts`, `calls.ts`,
  `risk.ts`, `token-call.ts`.
- [Security review](mcp-security-review.md), hardening backlog items M1 to M3 and F1.
- [Helios verification plan](helios-verification-plan.md): EVM state for stage 2.

## 1. Goal

Every MCP tool call gets a deterministic PAG decision before it runs.
The same policy, input and snapshot always give the same decision.
Stage 1 uses PAG for four things:

1. **Decision model.** Fixed order, deny wins, invariants, fail closed.
2. **Paper trading records.** A `paper` mode that decides and records, but does not move money.
3. **Backtests.** Replay recorded decision inputs against the same or a new policy.
4. **Audits.** PAG's audit writer for every decision, intent and outcome.

The design stays modular. The tool code calls one `PolicyEngine` interface.
PAG is the first engine behind it.

Stage 0 comes first: an HTTP transport, so that one long-lived process serves
all sessions and the agent needs no Docker access.

## 2. Decision: PAG in the `mcp` service, as a fork with an MCP analyzer

The `mcp` image contains the `policygate` binary. The `tool()` wrapper runs it
for each call. Upstream PAG cannot do this job without changes:

| Upstream fact (commit `c5f994a`) | Effect | Fork change |
|---|---|---|
| `runHook` examines only `Bash`, `PowerShell`, `Read`, `Write`, `Edit`. Other tools get no output. | Every Firebird tool gets "no decision". | New MCP analyzer, selected by tool name. |
| No output means "defer to the host prompt". Unreadable input also defers. | In a server there is no prompt after the guard. Defer would mean allow. | Host `mcp`: every path ends in `allow` or `deny`. |
| `hook.ToolInput` has only `command` and `file_path`. | No place for tool arguments or a snapshot. | Add `args` and `snapshot`. |
| Rules are RE2 regular expressions on text. `allow` rules only label the audit record. | No numbers, no budgets, no allowlist ("deny unless in this list" needs a negative lookahead, which RE2 does not have). | Typed `mcp:` config section with limits and lists. |
| Hook decisions are `deny` and `ask` only. | There is no explicit allow. | `allow` for host `mcp`. |
| `mode: observe` writes no decision. | The server cannot tell observe from defer. | Host `mcp` output always carries `mode` and the real decision. |
| The audit record holds `command`, `source`, `decision`, `reason`, `matched_by`. | Not enough to replay a decision. | Optional `input`, `snapshot`, `policy_hash`, `decision_id`, `record`, `status`, `code`. |

**Rejected alternative: upstream PAG without changes.** The server would send each
MCP call as a fake shell command, for example `pay_invoice --amount-sat 1000`,
with `tool_name: Bash`. This does not work, for the reasons in the table: no
number comparison, no allowlist, no allow decision, and a shell parser that
examines text that is not shell. Values from the agent would also need shell
quotation to stop them from changing the parse.

**Fork rules:**

- Fork repository `SatsBridge/PolicyApprovalGate`, branch `firebird`, remote
  `upstream` = `nobuo-miura/PolicyApprovalGate`. Fork rules go in its `FIREBIRD.md`.
- Same pattern as the `SatsBridge/phoenixd` fork (`phoenixd/Dockerfile`): the
  Firebird Dockerfile fetches the fork at a pinned commit and checks it with
  `git rev-parse HEAD`. A commit SHA, not a branch name, selects the source.
- Keep upstream's `LICENSE` (MIT). Put the new code in new files
  (`cmd/policygate/mcptool.go`, `internal/mcppolicy/`). Change upstream files
  only where section 5.1 says. Then a rebase on a new upstream release stays small.
- Offer the MCP analyzer upstream as an issue first. The upstream README says
  that tool coverage grows "only after behavior has been measured against a
  real host", so the testnet results of stage 1 are the evidence to send.
- The workspace checkout `../PolicyApprovalGate` stays a read-only reference.

## 3. Architecture

```
tools/call ──► tool() wrapper (TypeScript)
                 │
                 ├─ 1. readers ──► Snapshot (Phoenixd, holds file, vault, clock)
                 ├─ 2. PagEngine: spawn `policygate --host mcp`
                 │        stdin:  {tool_name, tool_input: {args, snapshot}, session_id}
                 │        PAG:    load config → MCP analyzer → decision → audit record
                 │        stdout: {decision, mode, source, code, matched_by, reason,
                 │                 cost_sat, decision_id}
                 ├─ 3. hold in the shared ledger (lock, holds file)
                 ├─ 4. `policygate record --kind intent` (must succeed)
                 │
                 ├─ deny  ──► isError {code, matched_by, reason}
                 ├─ paper ──► simulated result {paper: true, ...}
                 └─ allow ──► work(args)
                               └─ commit, release or keep the hold
                               └─ `policygate record --kind outcome` (best effort)
```

Who does what:

| Part | PAG (Go, fork) | Firebird server (TypeScript) |
|---|---|---|
| Decision: order, invariants, limits, lists | Yes | No |
| Normalization before match | Yes | Sends raw arguments |
| Snapshot: Phoenixd reads, spent and held amounts, clock | Reads it, does no I/O | Builds it |
| Budgets across sessions: holds file, lock | No (PAG is stateless) | Yes |
| Modes: decides `mode` | Yes | Applies it (runs or does not run the tool) |
| Audit file: format, `0600`, lock, redaction | Yes, one writer | Calls `policygate record` |
| `evaluate`, `replay`, `backtest`, `report` | Yes | No |

The interface that keeps the design modular:

```ts
export interface PolicyEngine {
  readonly id: string; // "policygate@<fork commit>"
  decide(input: DecisionInput): Promise<Decision>;
}
```

`PagEngine` implements it with a child process. Another engine (section 6,
stage 3) can replace it if it passes the same conformance tests.

## 4. Stage 0: HTTP transport

Stage 0 comes before stage 1. It closes backlog item H2 and makes H1 possible.

### 4.1 Why first

- Today the client starts the server with `docker compose exec`. So the agent's
  user must be in the `docker` group, and Docker access is root access (H1).
  With HTTP, the agent needs only a URL and a token.
- Today each session is a separate process. With HTTP, one long-lived process
  serves all sessions, so stage 1 can keep its budgets in memory (5.9).

### 4.2 Design

The HTTP transport goes in the existing `mcp` service: the same container and
image, no new service.

| Part | Design |
|---|---|
| Transport selection | `MCP_TRANSPORT=stdio` (default in the code) or `http`. The `mcp` service in Compose sets `http`. The E2E runner and development use stdio, with no change. |
| Endpoint | `POST`, `GET` and `DELETE` on `/mcp`, from `createMcpHandler` in `@modelcontextprotocol/server` (2.4.0, already installed), through `toNodeHandler` from the new dependency `@modelcontextprotocol/node` (same major version). No web framework. `GET /health` returns 200 with no body and needs no token. |
| Listen address | `0.0.0.0:8790` in the container, because Docker port publishing needs it. Compose publishes `127.0.0.1:${MCP_LISTEN_PORT:-8790}:8790` only. |
| Token | Bearer token from the new secret file `mcp_auth_token` (made by `scripts/init-secrets.sh`, same write rules as the other secrets). Both sides are hashed with SHA-256, then compared with `timingSafeEqual`. HTTP mode does not start without a token. |
| Host and Origin | `Host` must be in `MCP_ALLOWED_HOSTS` (default `127.0.0.1:<port>,localhost:<port>`). An `Origin` header, if present, must be a loopback origin. This stops DNS rebinding from a browser. |
| Request limits | Body at most 1 MiB. At most 16 open sessions. A session with no request for 30 minutes is closed. |
| Sessions | Stateful sessions with `Mcp-Session-Id`. Each session gets its own `McpServer` from `createServer`. |
| Shared objects | The Phoenixd client, the vault client and (stage 1) the guard are created once per process and shared by all sessions. |
| Vault close | **Change required.** Today `createServer` sets `server.server.onclose = () => vault.close()`. With many sessions, the first session that closes would close the vault for all sessions. Close the vault on process shutdown only. |
| Shutdown | On `SIGTERM`, stop new requests, wait up to 10 s for calls in progress, then close. A payment in progress keeps its unknown-outcome handling. |
| Errors | Transport errors go to stderr without request bodies. |

Client configuration (README):

```bash
claude mcp add --transport http firebird http://127.0.0.1:8790/mcp \
  --header "Authorization: Bearer $(cat secrets/mcp_auth_token)"
```

The agent's user can read the token. This is acceptable: the token gives access
to the guarded MCP tools only. The token must not give access to Docker or to
the other secrets (H1, H4).

A stdio-to-HTTP bridge for clients that have only stdio is not in stage 0.
Add it when such a client is needed. Like the LNURL vault reference's bridge, it
must never send a request twice: a repeated `commit` or payment can pay twice.

### 4.3 Tests

- Unit and MCP (`npm test`): no token, a wrong token and a token of another
  length → 401; a wrong `Host` → 403; a non-loopback `Origin` → 403; a body over
  the limit → 413; session limit; idle close; `GET /health` without a token.
- Two sessions at the same time: both list the tools and call a read tool.
  When one session closes, the vault of the other session still works.
- stdio mode still passes all current tests.
- Compose smoke: initialization, tool list and read calls over HTTP on the
  published port; 401 without the token; no listener on any address other than
  loopback on the host.
- The live E2E stays on stdio. It tests the tools, not the transport.

### 4.4 Work steps

| Step | Content | Done when |
|---|---|---|
| 0.1 | `index.ts`: transport selection, HTTP handler, token, Host and Origin checks, limits, shutdown. Vault closed on shutdown only. | Unit and MCP tests pass. |
| 0.2 | `init-secrets.sh` (`mcp_auth_token`), Compose (`MCP_TRANSPORT`, port, secret, health check), README client configuration. | Compose smoke passes. |
| 0.3 | Security review: close H2 with the verification. Update H1 with the steps for a separate agent user. | Docs reviewed. |

Stage 0 does not do H1 itself. A separate OS user for the agent is a host change
that the operator makes. The README describes it.

## 5. Stage 1

### 5.1 Fork changes

| File | Change |
|---|---|
| `internal/hook/hook.go` | `ToolInput` gets `Args json.RawMessage` and `Snapshot json.RawMessage`. `DecisionAllow`. |
| `cmd/policygate/main.go` | In `runHook`: a tool name with the configured prefix (`mcp__firebird__`) goes to the MCP analyzer. The tool name selects the analysis, as upstream does for shell and file tools. For host `mcp`: unreadable input, config error or a panic → `deny`. Never defer. |
| `cmd/policygate/mcptool.go` (new) | The MCP analyzer entry point. |
| `internal/mcppolicy/` (new) | Tool table, invariants, limits, lists. Pure functions of `(config, tool, args, snapshot)`. |
| `internal/rules/rules.go` | Strict `mcp:` config section. `mode: paper`. An MCP-only config does not need the built-in shell rules: no `MissingDefaultRules` warning for it. |
| `internal/audit/audit.go` | Optional record fields (section 5.10). The same writer and lock. |
| `cmd/policygate/commands.go` | `evaluate --tool T --tool-input FILE`. New `record`, `replay`, `backtest`, `report`. |

Go tests follow upstream style: table tests and fuzz seeds for the analyzer
input. Each invariant has a test that proves that no config value turns it off.

### 5.2 Image

- New stage in `mcp/Dockerfile` from the Go 1.26 Alpine image, pinned by digest
  (rule: `.claude/rules/containers.md`). `ARG POLICYGATE_REPO` and
  `ARG POLICYGATE_COMMIT`; `git fetch --depth 1` of that commit; then
  `test "$(git rev-parse HEAD)" = "${POLICYGATE_COMMIT}"`, as in `phoenixd/Dockerfile`.
  Go module downloads use a BuildKit cache mount and are checked by `go.sum`.
- In that stage: `go test ./...`, then `CGO_ENABLED=0 go build -trimpath -ldflags=-buildid=`.
  A failing Go test stops the image build.
- The runtime image gets one static file: `/usr/local/bin/policygate`. It runs as
  UID 1000, as the server does. The root file system stays read-only.
- Config: `./mcp/policygate.yaml` mounted read-only at `/etc/firebird/policygate.yaml`.
  Audit: `/data/policy/audit.jsonl` on the existing `vault_data` volume.

### 5.3 Policy config

PAG format (YAML, `config_version`, strict) with the new `mcp:` section.

```yaml
config_version: 1
mode: observe                  # enforce | observe | paper
audit:
  enabled: true
  path: /data/policy/audit.jsonl
  command_mode: hash           # arguments: hash | full | none
  max_bytes: 0                 # 0: no rotation. The log is kept indefinitely (D5).
  max_files: 0
mcp:
  tool_prefix: mcp__firebird__
  audit_reads: false
  limits:
    max_payment_sat: 100
    session_budget_sat: 300
    daily_budget_sat: 1000
  lightning_fee_reserve: { base_sat: 5, ppm: 10000 }
  on_chain: { vbytes_reserve: 400, max_feerate_sat_vb: 10 }
  tools:
    pay_invoice: { kind: spend }
    pay_offer: { kind: spend }
    pay_lightning_address: { kind: spend, allowed_domains: [testnet.phoenixwallet.me] }
    pay_on_chain: { kind: spend }
    bump_fee: { kind: spend }
    lnurl_auth: { kind: spend, allowed_hosts: [satsbridge.com] }
    commit: { kind: spend, max_fee_sat: 100 }
    create_invoice: { kind: write, max_amount_sat: 5000, require_amount: true }
    create_offer: { kind: write, max_amount_sat: 5000 }
    prepare_batch: { kind: write }
    vault_status: { kind: write }
    get_vault_balance: { kind: write }
    get_receipts: { kind: write }
    # ... and the 13 read tools with { kind: read }
```

**Limit values are test values** (decision D2 in the security review). They are
small, so that a mistake costs little and the tests reach the limits. They are
not reviewed values for real funds.

| Value | `policygate.yaml` (default) | `policygate.e2e.yaml` (live E2E) | Why |
|---|---|---|---|
| `max_payment_sat` | 100 | 3 000 | E2E pays 1–10 sat over Lightning and 2 000 sat on chain. The on-chain cost is 2 000 + 2 sat/vB × 400 vB = 2 800 sat. |
| `session_budget_sat` | 300 | 6 000 | E2E reserves about 100 sat for Lightning, 2 800 sat on chain and 2 000 sat for `bump_fee` (5 sat/vB × 400 vB). |
| `daily_budget_sat` | 1 000 | 10 000 | Two E2E runs per day. |
| `lightning_fee_reserve` | 5 sat + 1 % | same | Measured routing fee: 4 sat for a 10 sat payment. |
| `max_feerate_sat_vb` | 10 | 10 | E2E uses 2 and 5 sat/vB. |
| `create_invoice`, `create_offer` `max_amount_sat` | 5 000 | 5 000 | A large incoming payment can make Phoenixd buy liquidity (24 439 sat measured for one channel open). |
| `commit` `max_fee_sat` | 100 | 100 | A batch fee was 14 sat in the reference measurements. `VAULT_MAX_FEE_SAT` (5 000) stays as a second ceiling. |

The default config denies `pay_on_chain` of the E2E amount. This is correct:
the on-chain E2E phase uses the E2E config. `ask_above_sat` is not set in either
config, because in stage 1 it would only be a second, lower limit (decision D1).
The unit tests cover it.

Rules:

- An unknown key, a missing tool, or a tool in the config that the server does
  not register is a config error. The server sends its tool list in the first
  call's snapshot, and PAG compares it with the config.
- A config error: spend and write tools deny with `source: policy_error`. Read tools run.
- A list that is present but empty allows nothing (`lnurl_auth.allowed_hosts: []`).
- `ask_above_sat`: in stage 1, `ask` becomes `deny`, as upstream PAG does for a
  host that cannot ask. So it acts as a lower limit.
- `on_chain.vbytes_reserve`: the mining fee is not known before the transaction
  exists. The guard reserves `feerate × vbytes_reserve`. Live E2E measured about
  154 vB (splice-out) and 203 vB (CPFP child).
- `policy_hash` is the SHA-256 of the config file. PAG keeps a copy at
  `/data/policy/configs/<hash>.yaml`, so that `replay` finds the config of any decision.

### 5.4 Adapter protocol

Request on stdin (one JSON object):

```json
{"hook_event_name":"PreToolUse","session_id":"<process uuid>","cwd":"/",
 "tool_name":"mcp__firebird__pay_invoice",
 "tool_input":{"args":{"invoice":"lntb…","amountSat":null},
   "snapshot":{"now":1764842400000,"node_chain":"testnet",
     "invoice":{"chain":"testnet","amount_msat":1000000,"payment_hash":"…"},
     "outgoing_status":"none",
     "spent":{"session_sat":0,"daily_sat":4100,"held_sat":0},
     "open_unknown":[],"tools":["get_info","…"]}}}
```

Response on stdout, host `mcp` only:

```json
{"decision":"deny","mode":"enforce","source":"mcp.limit","code":"daily_budget",
 "matched_by":"mcp.limits.daily_budget_sat=5000","reason":"…","cost_sat":1020,
 "decision_id":"…"}
```

How the server reads the result:

| Result | Server action |
|---|---|
| `allow`, `deny` | As given, then the mode (5.8). |
| `ask` | `deny` in stage 1. |
| No output, invalid JSON, exit code other than 0, or no answer in 2 s | `deny` with `code: engine_error`. The server writes its own audit line to stderr. |

One process per call costs a few milliseconds (Go start, YAML load).
Step 1.5 measures it. The target is below 50 ms at the 95th percentile.

### 5.5 Tool table

| Tool | Kind | Cost that the guard reserves | Checks in stage 1 |
|---|---|---|---|
| 13 read tools (`get_*`, `list_*`, `decode_*`, `estimate_liquidity_fees`) | read | 0 | Allow. Recorded only when `audit_reads` is true. |
| `create_invoice` | write | 0 | `max_amount_sat`, `require_amount`. A large incoming payment can make Phoenixd buy liquidity. |
| `create_offer` | write | 0 | `max_amount_sat`. |
| `vault_status`, `get_vault_balance`, `get_receipts` | write | 0 | Allow. The vault client already pins the login host. |
| `prepare_batch` | write | 0 | Allow (existing vault checks). EVM rules come in stage 2. |
| `pay_invoice` | spend | amount + Lightning fee reserve | Invariants, budgets, `ask_above_sat`. |
| `pay_offer` | spend | amount + Lightning fee reserve | Invariants, budgets. |
| `pay_lightning_address` | spend | amount + Lightning fee reserve | `allowed_domains` (if present), budgets. |
| `pay_on_chain` | spend | amount + `feerate × vbytes_reserve` | Address network, `max_feerate_sat_vb`, budgets. |
| `bump_fee` | spend | `feerate × vbytes_reserve` | `max_feerate_sat_vb`, budgets. |
| `lnurl_auth` | spend | 0 | LNURL form, host rules, `allowed_hosts`. |
| `commit` | spend | batch fee + Lightning fee reserve | `max_fee_sat`, budgets. The server reads the fee from the prepared batch (new `vault.peek(k1)`). |

### 5.6 Decision order in the MCP analyzer

The first deny stops the order.

1. **Config.** Error → deny write and spend tools (`policy_error`).
2. **Table.** Tool not in the config → deny (`unknown_tool`).
3. **Normalize.** Trim. Remove a `lightning:` prefix. Refuse mixed case in
   bech32 strings. Lower-case hex values and host names.
4. **Invariants** (5.7) → deny, `source: mcp.invariant`.
5. **Limits and lists** → deny, `source: mcp.limit`.
6. **Ask rules** → `ask`, `source: mcp.ask`.
7. **Allow**, `source: mcp.allow`.

### 5.7 Invariants

In Go, in `internal/mcppolicy/`. No config value can turn them off.

| Code | Rule |
|---|---|
| `chain_mismatch` | The invoice or offer chain must equal the node chain. |
| `amount_unknown` | A spend must have a known amount: from the invoice or offer, or from `amountSat`. |
| `amount_override` | An invoice with its own amount takes no `amountSat`. (Today the tool accepts both.) |
| `duplicate_hash` | The payment status must be `none` or `failed`. `pending` or `succeeded` → deny. |
| `unreconciled` | A hold with an unknown outcome is open for the same offer, address and amount → deny until it is reconciled. `pay_offer` and `pay_lightning_address` have no hash before payment, so this replaces `duplicate_hash` for them. |
| `address_network` | A `pay_on_chain` address must be for the node chain (testnet3: `tb1`, `m`, `n`, `2`). |
| `lnurl_form` | `lnurl_auth` accepts only LUD-04 bech32 or LUD-17 `keyauth://`. Then `https`, `tag=login` and a 64-hex `k1`. PAG decodes the LNURL itself; it does not trust a decoded value from the snapshot. |
| `lnurl_host` | No IP literal, `localhost`, single-label name (for example `phoenixd`), `.local` or `.internal`. |
| `snapshot_missing` | A spend tool with no snapshot, or with a snapshot that lacks a field that a rule needs → deny. |
| `observe_on_mainnet` | On a mainnet node, `observe` acts as `enforce`. |

The server adds one more invariant, because only it writes the audit intent:
`audit_unavailable`. If `policygate record --kind intent` fails, deny and release the hold.

### 5.8 Modes and paper trading records

| Mode | Decision | Tool runs | Ledger | Record `source` |
|---|---|---|---|---|
| `enforce` | Applied | Only on allow | Real holds | `<source>` |
| `observe` (upstream) | Recorded, not applied | Always | Real holds, real spend | `observe:<source>` |
| `paper` (fork) | Applied | Spend tools: never. Read and write tools: yes. | Paper holds, separate file | `paper:<source>` |

Paper mode:

- A spend tool returns `{"paper": true, "decision": "allow", "cost_sat": …, "would_call": "payinvoice", …}`.
  The words "paper: no funds moved" are the first line of the text.
- A denied paper call gets the same error as in `enforce`.
- The paper ledger is `/data/policy/paper-holds.json`. It uses the same limits as the real ledger; there are no separate paper limits (decision D4).
- Each paper decision has an outcome record with `status: "paper"`. These are
  the paper trading records. Stage 4 adds simulated fills to the same records.
- `mcp.tools.<name>.mode` can override the mode for one tool.

### 5.9 Shared state between sessions (server)

After stage 0, one long-lived process serves all HTTP sessions, and the budgets
are in memory in that process (the reference's `SpendLedger`). PAG is stateless.
The holds file and the lock stay, for three reasons:

- An unknown-outcome hold must survive a restart.
- The operator CLI (`policy-holds`) runs in a second process.
- In development, a stdio process (`docker compose exec`) can run beside the HTTP server.

The file is the durable copy. The process reads it at startup and writes each
change under the lock.

- State directory: `/data/policy/` on the `vault_data` volume.
- Lock: `mkdir /data/policy/lock` (atomic) with PID and time. Stale after 30 s.
- For each spend: read the Phoenixd snapshot → lock → read the holds file →
  add `spent` and `held` to the snapshot → run PAG → write the hold → unlock →
  call the tool. Inside the lock there are only file operations and the PAG process.
- Holds file `/data/policy/holds.json`: entries `open`, `unknown` or `settled`.
  A settled entry stays for 24 h with its payment hash or payment ID.
- Daily spend = Phoenixd history for 24 h + settled holds that are not in the
  history + open and unknown holds. The settled holds cover a payment that
  settles after the history read. The history time filter uses `completedAt`,
  and a pending payment has none, so the holds file covers pending payments.
- **Do not copy the reference's subtype exclusion list as it is.** In Firebird,
  `pay_on_chain` is a `splice_out` and `bump_fee` is a `splice_cpfp`. Count them.
  Do not count `auto_liquidity` and `manual_liquidity`. Count a missing or new subtype.
- Session budget: per MCP session (`Mcp-Session-Id`) in HTTP mode, per process in stdio mode. In memory.
- Hold life cycle: `commit` on a known result. `release` on a definite failure
  (`PaymentFailedError`, `OnChainRefusedError`, or `InputError` before any request).
  **Keep** on `PaymentUnknownError` or any other error after a request. At each
  decision, the server checks open holds that have a hash against `getOutgoingByHash`.
- Operator commands for holds are in `policy-holds` (a small server CLI), never MCP tools.

### 5.10 Audit

PAG writes every record, so the file has one writer, one lock and one format.

- Decision records: written by the hook run itself (upstream behavior).
- Intent and outcome records: `policygate record --kind intent|outcome`,
  with JSON on stdin and the `decision_id`.
- Upstream fields stay: `time`, `tool_name`, `host`, `cwd`, `command`, `source`,
  `decision`, `reason`, `matched_by`. For MCP calls, `command` holds the argument
  digest. New optional fields: `record`, `decision_id`, `session`, `mode`, `code`,
  `policy_hash`, `cost_sat`, `input`, `snapshot`, `status`.
- `command_mode: hash` hashes the invoice, offer and payer note, and the `k1` of
  an LNURL. Addresses and amounts stay in plain text. Never a preimage, password,
  signature or full invoice.
- Upstream rules stay: file mode `0600`, no symlink follow, cross-process lock.
- Retention: indefinite by default (decision D5). `max_bytes: 0` turns off
  upstream rotation, which would delete the oldest file. No fork change is necessary.
  One file grows by about 1–2 KB per recorded call. `policygate report` prints the file size.
- The log is on the `vault_data` volume. `docker compose down -v` deletes it,
  with the vault pin. Back up the volume before such a command (backlog H6 and B1).
- Intent must be written before the action. An outcome is best effort; a failure
  goes to stderr and the hold stays.
- The vault's `audit.jsonl` stays. Its `commit` records get the `decision_id`.

### 5.11 Backtests

PAG subcommands. They make no Phoenixd call. Run them with
`docker compose run --rm --no-deps mcp policygate …`.

| Command | What it does |
|---|---|
| `check-config` (upstream) | Validates the config, including the `mcp:` section. |
| `evaluate --tool T --tool-input FILE` | One decision. Dry run. |
| `replay --log FILE` | Runs every recorded decision again with its recorded config (by hash) and snapshot. Every decision must be identical. A regression test after a fork change. |
| `backtest --log FILE --config candidate.yaml` | Runs the recorded inputs in order with a candidate config. Computes the budgets again from the candidate's own allows. Prints counts by decision and code, sat spent, and every changed decision. |
| `report --log FILE` | Totals by tool, decision, code and day. |

Limit of `backtest`: a call that the old config denied never ran, so its outcome
is unknown. The backtest counts its full reserved cost.

### 5.12 Changes in Firebird

- `mcp/src/policy/`: `engine.ts` (interface, `PagEngine`), `snapshot.ts` (readers),
  `ledger.ts` (holds, from the reference's `SpendLedger`), `lock.ts`, `restore.ts`, `guard.ts`.
- `server.ts`: `createServer(client, vault, guard)`. The `tool()` wrapper calls
  the guard before and after `work()`. A deny returns `isError` with `{code, matched_by, reason}`.
- New read tool `get_policy`: mode, policy hash, limits and the remaining budget.
- Tool descriptions and server instructions: remove "without spending limits or
  approval rules". Say that an operator policy checks each spend.
- `index.ts`: start the guard and run `restore` before the first tool call.
- `vault/client.ts`: `peek(k1)` returns the fee and payment hash of a prepared batch.
- `Dockerfile`, `docker-compose.yml`: section 5.2. The `e2e` runner gets its own
  config with limits above the test amounts, and a `tmpfs` at `/data/policy`
  (its root file system is read-only and it has no volume).
- CI: no Go job in `lint.yml`. The image build runs the Go tests. `hadolint`
  checks the new stage.
- Docs: `testing.md`, README, this file, security review (close M1 and M2).

### 5.13 Tests

Go (in the image build): analyzer table tests, invariant tests, fuzz seeds,
`replay` and `backtest` tests, config strictness, host `mcp` never defers.

Node (`npm test`, no network), with a stub `policygate` for unit tests and the
real binary for integration tests (built once by the test script when Go is
present, else skipped with a message):

- Every registered tool has a config entry.
- Engine errors (no output, bad JSON, timeout, exit 1) → deny.
- Modes: `observe` runs the tool; `paper` sends zero spend requests to the fake
  Phoenixd and writes `status: paper`.
- Budget race: two child processes, each tries a payment that fits alone. Exactly one passes.
- `PaymentUnknownError` keeps the hold. A retry with the same hash gives `duplicate_hash`.
- Intent record failure → deny and release.
- Coverage stays at or above the current level (99.36% lines, 94.55% branches).

Compose smoke: the binary in the image, the config mount, `check-config`,
`observe` mode, the audit file with mode `0600`, `get_policy`.

Live E2E: in `enforce` mode with the E2E config. All current payments pass.
One payment over `max_payment_sat` gets `deny`, and `list_outgoing` shows no new payment.

### 5.14 Work steps

Each step is one commit and ends with its tests passing.

| Step | Where | Content |
|---|---|---|
| 1.1 | GitHub | Fork, branch `firebird`, `FIREBIRD.md`, remote `upstream`. No code change yet. |
| 1.2 | fork | `hook.go` input fields, host `mcp`, never defer, `allow`. |
| 1.3 | fork | `mcp:` config section, `mode: paper`, tool table, invariants, limits. |
| 1.4 | fork | Audit fields, `record`, `evaluate --tool-input`, `replay`, `backtest`, `report`. |
| 1.5 | Firebird | Dockerfile stage, Compose context and mount, `policygate.yaml` (`observe`). Measure the call time. |
| 1.6 | Firebird | `PagEngine`, snapshot readers, holds, lock, restore, guard, `get_policy`, descriptions. |
| 1.7 | Firebird | Docs, Compose smoke, live E2E. |

### 5.15 Rollout

1. Ship step 1.7 with `mode: observe` on testnet. Run the live E2E and normal sessions.
2. Read `policygate report`. Tune limits with `backtest` on the recorded log.
3. Use `paper` mode for agent trials that need no real spend.
4. Change to `enforce`. Run the live E2E again. Close M1 and M2 in the security review.
5. Send the upstream issue with the measured results.
6. Extract the learnings to `.claude/learnings.md`. Stage 1 is done only after this step.

## 6. Later stages

### Stage 2: EVM vault policy and approval

- New MCP analyzer rules for `prepare_batch` and `commit`: target allowlist that
  also checks the ERC-20 recipient or spender, per-asset limits in base units,
  no raw calldata by default, no call to the Safe itself (backlog M4).
  Port the logic of the reference's `calls.ts`, `risk.ts` and `token-call.ts` to Go.
  Do not take its defaults: there, an empty target list now means allow all.
  Here, an empty list means allow nothing.
- Snapshot readers for verified EVM state from the
  [Helios verification plan](helios-verification-plan.md).
- `ask` through MCP elicitation when the client declares the capability.
  Without it, `ask` stays `deny`. The hard limits stay the control.

### Stage 3: second engine and upstream

- If upstream accepts the MCP analyzer, change `POLICYGATE_REPO` and `POLICYGATE_COMMIT` to upstream.
- The stage 1 tests become a conformance suite. A second engine (for example,
  a TypeScript port of the same rules) must pass it. `backtest --engine`
  compares two engines on the same log.

### Stage 4: trading engine

- A separate `strategy` container: no secrets, no network or only a read-only
  price feed, read-only root, `cap_drop: [ALL]`, limits on CPU time, memory and
  processes. Consider gVisor or Python in WASM. Backlog item F1.
- Strategies output intents as data (`{pair, side, amount, max_price}`). They
  cannot sign or pay. Each intent goes through PAG as a tool call.
- New rules: largest order, largest position, orders per minute, spend per
  period, slippage, difference from an oracle price, pair allowlist, kill switch.
- Paper trading: `paper` mode plus simulated fills from quotes, in the same records.
- Strategy backtests: recorded market data → strategy → intents → PAG, with
  the same config and record format.

## 7. Out of scope

- PAG shell and file analysis inside the image. MCP calls do not contain shell commands.
- PAG as a host hook: backlog item H6. Without H1, an agent with Docker access
  can go around every control in this plan, including the PAG config file.

## 8. Open questions

Answered 2026-12-03: fork name (confirmed, see Inputs), limits (test values,
section 5.3, D2), `ask` → `deny` in stage 1 (D1), no separate paper limits (D4),
audit logs kept indefinitely by default (D5), HTTP transport first as stage 0 (section 4).
The decisions are in the [security review](mcp-security-review.md#policy-engine-decisions-2026-12-03).

Open: none.
