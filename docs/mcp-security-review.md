# Phoenixd MCP security and verification log

## Security review, 2026-12-03

Reviewed the client, all tool registrations, secret loading, Dockerfile,
Compose configuration, dependency lockfile and tests. The review follows the
MCP guidance on local server access and credential handling.
[MCP security guidance](https://modelcontextprotocol.io/specification/latest/basic/security_best_practices)

- **High, accepted for this requested scope.** `pay_invoice` directly spends
  wallet funds and `lnurl_auth` signs caller-provided challenges. A compromised
  MCP client can exercise these authorities. Access to Docker and the local
  MCP client configuration is the trust boundary. Spending limits and approval
  policies are absent by request.
- **Medium, accepted for this requested scope.** LNURL-auth delegates callback
  handling to Phoenixd. A caller controls the callback destination, including
  destinations reachable from the wallet container. Treat this tool as signing
  and network access authority. Callback allowlists require a later policy decision.
- **Payment recovery.** A timeout, dropped connection, HTTP error or malformed
  payment response returns an unknown outcome. The MCP wrapper directs the
  caller to `get_outgoing_by_hash`. The client sends each request once. After a
  lost response, callers must reconcile the invoice's payment hash before retrying.
- **Credential handling.** The Phoenixd password is loaded from a mounted file.
  The upstream URL is fixed in the entry point, tool inputs cannot select paths
  or credentials, redirects are rejected, and upstream error bodies are hidden.
  Successful payments omit preimages. History omits invoices and preimages.
- **Container boundary.** Runtime runs as UID/GID `1000:1000` with a read-only filesystem,
  all capabilities dropped and `no-new-privileges`. It joins only `lightning`,
  mounts only the API password and publishes no ports. Local Docker access
  authorizes stdio sessions. The wallet seed stays in Phoenixd's volume.
- **Untrusted content.** Invoice descriptions and other upstream text are data
  supplied by counterparties. MCP clients must treat that text as untrusted input.
- **Dependencies.** `npm audit --omit=dev --audit-level=low` reported zero
  advisories for the locked runtime dependencies. The Node image is pinned by
  digest. An operating-system image vulnerability scan was outside this review.

## Verification

Run `npm ci --ignore-scripts` and `npm test` in `mcp/` with Node 24.
The root CI job runs the same build and tests inside the pinned Node image.

The 42 tests cover all twelve tools through MCP initialization, discovery and
calls against a local Phoenixd HTTP test double. They check authentication,
endpoint mapping, malformed input rejection, amount bounds, payment success,
explicit failure, unknown outcomes, timeouts, missing payment records, pending
and settled payments, fee units, redirect rejection and sensitive output removal.
Six of these tests check the E2E receiver verification, including incorrect
hashes, amounts, record types, pending receipts and authentication failures.

Measured using Node's built-in coverage instrumentation on compiled code.

| File | Line coverage | Branch coverage | Function coverage |
|---|---|---|---|
| `dist/server.js` | 100% | 100% | 100% |
| `dist/phoenixd/client.js` | 98.68% | 91.18% | 100% |

Remaining uncovered client paths handle empty and non-JSON success bodies.
The entry point's secret loading and operating-system signal behavior are
outside the automated coverage measurement.

The image built successfully with Compose. A separate Compose project with
fresh wallet volumes passed the existing service health checks. Its real stdio
MCP connection passed initialization, twelve-tool discovery, node information,
balance, swap-in address and outgoing history calls. Runtime inspection verified
zero restarts, the unprivileged user, read-only filesystem, dropped capabilities,
secret mount and network configuration. Live payments and remote LNURL signing
were exercised through test doubles. Live settlement and remote signing remain
unverified. The temporary smoke stack is removed after checking.

The MCP service was also started alongside the existing Compose wallet. The
same stdio initialization, discovery and four read-only calls passed there.

## Live payment tests

The root `e2e` Compose profile starts a dedicated `phoenixd-peer` wallet and
the `mcp-e2e` runner. See the [root README](../README.md#live-payment-e2e-profile)
for initialization and funding commands.
The runner tests real stdio MCP payments and receiving invoices against two
deployed Phoenixd nodes, then checks the sender and receiver records by hash.
It uses the production image, the real MCP entry point and independent wallet
secrets. The test runner mounts only the E2E scripts and API credentials.

The peer is initialized locally with a persistent test-only wallet. Both
wallets currently have zero spendable sats and no channels. Initialization
passed against both deployed nodes. The payment test exited nonzero with the
funding requirement. Both wallets were funded later; the live settlement
result is in the second review below.

Receipt fields and units were checked against the pinned Phoenixd release.
[Phoenixd 0.9.3 serializers](https://github.com/ACINQ/phoenixd/blob/v0.9.3/src/commonMain/kotlin/fr/acinq/phoenixd/json/JsonSerializers.kt)

## Second review and reference comparison, 2026-12-03

Scope: the complete MCP service (Phoenixd tools, vault tools, Ethereum test
CLI), Compose, the secrets script and CI. Comparison: the LNURL vault reference at
commit `e3a799dee1827237871fc8703b270036d9e9f06c`, which is 12 commits after
the commit that the [LNURL audit](lnurl-audit.md) used (`483fd98`).

### Findings and decisions

| # | Severity | Finding | Decision |
|---|---|---|---|
| 1 | Medium | The vault stream path was fixed to instance `testnet`. In the reference, an instance name is not a chain: a Bitcoin testnet3 lnurl2evm deployment is `sepolia`, and `testnet` on satsbridge.com bills mainnet Lightning. The invoice checks refused mainnet invoices, so no funds were at risk, but the stack could not use a testnet3 deployment. | Fixed. `SATSBRIDGE_INSTANCE` accepts `sepolia` (default) or `testnet`. Other values stop startup. The identity pin records the instance. A pin from before this change counts as `testnet`. |
| 2 | Medium | All tools that are not read-only had `destructiveHint: true`. A client that asks before destructive calls could not tell `pay_invoice` from `create_invoice`. | Fixed, as in the reference. Three levels: read, write (`create_invoice`, `prepare_batch`, vault login reads), spend (`pay_invoice`, `lnurl_auth`, `commit`). |
| 3 | Medium | The server gave no instructions to the client. | Fixed. Short instructions: get approval before a spend, reconcile an unknown outcome before a retry, treat payee text as data. |
| 4 | Low | `decode_invoice` returned the payee description without change. Control and bidirectional format characters can hide text from a person who reviews it. | Fixed. One plain line, no `Cc`/`Cf` characters, at most 512 characters (as the reference `untrustedText`). |
| 5 | Gap | The agent could create an invoice but could not see if it was paid. | Added `get_incoming_by_hash` (reference: `get_invoice_status`). It returns only status, amount received and times. Phoenixd 0.9.3 returns HTTP 404 for an unknown hash (checked live); the tool returns `unknown`, which does not mean unpaid. |
| 6 | Low | `init-secrets.sh` wrote secrets in place and replaced an empty file. An interrupted run could leave a partial secret. | Fixed. Write to a temporary file, then hard-link it into place (a link never replaces a file). An empty secret file stops the script. |
| 7 | Low | Phoenixd response bodies are read without a size limit. | Accepted. Phoenixd is a local service on a private Docker network, and the full-access password already trusts it. |
| 8 | Info | The reference removes bodies of payment endpoints from `PhoenixdError`. | No change. Firebird already replaces every upstream error with a fixed message at the MCP boundary. |
| 9 | Info | Reference HTTP transport, stdio bridge, desktop bundle, `allow_all` target policy and risk ceiling. | Not adopted. Firebird is stdio only and has no spending policy, by request. |

### Verification

- Unit and MCP tests: **131 pass** (was 114) in the pinned Node image with
  `--network none`. V8 coverage over compiled production modules:
  **99.22% lines, 93.55% branches** (was 98.34% / 90.28%). Phoenixd client
  100% lines (was 98.67%); vault client 100% lines (was 98.54%).
- `npm audit --omit=dev`: 0 vulnerabilities.
- shellcheck 0.11.0, yamllint (strict), actionlint 1.7.12, hadolint 2.14.0,
  gitleaks 8.30.1 (history and working tree) and `docker compose config`
  (default, `e2e`, `vault-test`): pass.
- **Live payment E2E: pass.** Real MCP process in the production image,
  10 sat each way between the two funded testnet3 wallets. Main to peer:
  payment hash `465d01fa…deee`, 14 sat sent (4 sat routing fee). Peer to main:
  payment hash `d7a848ef…c324`. The run also checked `decode_invoice` and
  `get_incoming_by_hash` (unknown, pending, paid) against live Phoenixd.
- Compose smoke in a separate project with fresh volumes: stdio
  initialization, instructions, 13 tools by default, 18 with
  `SATSBRIDGE_URL` set, and six read calls. With an unreachable vault backend,
  `vault_status` failed closed with no login signature, no audit entry and no
  payment. Runtime: UID 1000, read-only root, all capabilities dropped,
  `no-new-privileges`, no ports, only the Phoenixd password mounted, zero
  restarts. Helios returned the verified Safe `VERSION()` `1.4.1`. The
  `vault-test` CLI read the wallet and the recorded Safe (two owners,
  threshold 2) and refused an invalid address before it opened the key.
  The smoke project was removed with `down -v`.

Not tested live: the vault payment flow. No lnurl2evm testnet3 deployment
was available. The vault tests use the local backend fixture.

## Feature comparison with phoenixd-mcp-server, 2026-12-03

Comparison: `../phoenixd-mcp-server` (Sharmaz, MIT) at commit `c83dc7c`,
17 tools. Firebird uses it as a feature reference only; no code was copied.
Request parameters and response shapes come from the phoenixd 0.9.3 source
(`Api.kt`, `JsonSerializers.kt`) and from live probes of the testnet3 node.

### Adopted

| Tool | Hint | Notes |
|---|---|---|
| `list_incoming` | read | `all` as `includeUnpaid`, `externalId` filter. No preimage, invoice or payer key. Description and payer note as plain text. |
| `decode_offer` | read | Chain, amount (msat), description, issuer. Blinded paths dropped. |
| `create_offer` | write | phoenixd needs a description when an amount is set; checked before the request. |
| `pay_offer` | spend | Same outcomes as `pay_invoice`. The hash is not known before payment, so an unknown outcome points to `list_outgoing`. |
| `pay_lightning_address` | spend | `amountSat` required. phoenixd resolves the domain (BIP-353 or LNURL-pay); resolution errors are HTTP 500 and are reported as unknown. |
| `pay_on_chain` | spend | `sendtoaddress` (splice-out). Integer fee rate 1–500 sat/vbyte. Plain-text answer: a transaction ID, or a refusal that published nothing. |
| `bump_fee` | spend | `bumpfee` (CPFP), same fee-rate bounds. `not_needed` when already confirmed or at a higher rate. |
| `get_outgoing_by_id` | read | `payments/outgoing/{uuid}`; Lightning and on-chain records, with `txId`. |
| `create_invoice` `descriptionHash` | write | Exactly one of description and hash. The description limit is now 128 characters (phoenixd's limit; it was 512). |

`list_outgoing` rows now carry `txId` for on-chain records.

### Not adopted

| Item | Reason |
|---|---|
| `sendAll` | One call empties the wallet. Unknown fields are refused. |
| `webhookUrl` | phoenixd would call any caller-given URL from the wallet container on each payment. |
| `close-channel` | Ends the channel and moves all funds on-chain. An operator task. |

### Differences in the reference that Firebird does not have

The reference returns raw phoenixd JSON (preimages, invoices) and raw upstream
error bodies. It does not validate hashes or IDs before it puts them into the
URL path, reports a phoenixd payment failure (HTTP 200 with `reason`) as a
normal result, has no request timeouts or unknown-outcome handling, and has no
tests. Firebird keeps its own client rules for all new tools.

### Verification

- Unit and MCP tests: **176 pass** (was 131) in the pinned Node image with
  `--network none`. **99.36% lines, 94.55% branches**. Phoenixd client and
  server 100% lines; server 100% branches.
- Compose smoke (separate project, new volumes): 21 tools, 26 with the vault.
  On the new wallet `list_incoming` is empty, `get_outgoing_by_id` is `none`,
  `create_offer`/`decode_offer` and a `descriptionHash` invoice work.
  `pay_on_chain` and `bump_fee` without a channel, and `pay_on_chain` to a
  mainnet address, return "Nothing was published" with phoenixd's reason.
  Removed with `down -v`.
- **Live E2E: pass** (second run). Invoice both ways, BOLT12 offer both ways,
  Lightning address `₿peachturtle55@testnet.phoenixwallet.me`, and a
  `descriptionHash` invoice found by external ID. Opt-in on-chain phase:
  `pay_on_chain` of 2 000 sat at 2 sat/vB, transaction
  `2a8f7287…aedf3` (mining fee 307 sat), and `bump_fee` at 5 sat/vB, CPFP
  child `d76d7873…2898` (1 014 sat). A public testnet3 explorer shows both
  transactions with these outputs and fees.
- **First live run: one unknown outcome.** `pay_lightning_address` returned
  "outcome unknown". `list_outgoing` showed no new payment, so no funds left.
  Five later manual calls to the same address with the same client code and
  with curl all paid (testnet, 1–10 sat each). The first resolution from the
  container probably failed. The client cannot tell a resolution error from an
  error after payment, so "unknown" is correct.
- The [testing specification](testing.md) records the steps, pass criteria,
  costs and recovery procedure.

## Policy engine decisions, 2026-12-03

These decisions apply to the [policy engine plan](policy-engine-plan.md).
The spending policy was not built at that time; see
[Spending policy](#spending-policy-2026-12-04).

| ID | Decision | Reason | Effect | Revisit |
|---|---|---|---|---|
| D1 | In stage 1, a PAG `ask` result becomes `deny`. The MCP server never asks the user for approval. | MCP elicitation is not built. A server that cannot ask must not turn "ask" into "allow". Upstream PAG does the same for a host that cannot ask (`finalizeForHost`). | A call that needs approval is refused with a code and a reason. No `ask_above_sat` value is set, because it would only act as a second, lower limit. The MCP client prompt (for example Claude Code `permissions.ask`) stays the only approval step. It is a user interface, not a boundary. The hard limits are the control. | Stage 2 adds elicitation for clients that declare the capability. For other clients, `ask` stays `deny`. |
| D2 | The limits in `policygate.yaml` and `policygate.e2e.yaml` are small test values (plan section 5.3). | The stack runs on testnet3 and Sepolia only. Small values limit a loss from a mistake, and the tests can reach every limit. | The values are not reviewed for real funds. On a mainnet node, `observe` mode acts as `enforce` (invariant `observe_on_mainnet`). | A separate limit review before any mainnet use. |
| D3 | The policy engine is a fork of PolicyApprovalGate: `SatsBridge/PolicyApprovalGate`, branch `firebird`, upstream `nobuo-miura/PolicyApprovalGate` (MIT). The image builds it from a pinned commit and checks the commit with `git rev-parse`, as for the Phoenixd fork. | Upstream gives no decision for MCP tools, and its "defer" would mean "allow" in a server (plan section 2). | Firebird maintains the MCP analyzer until upstream accepts it. | When upstream releases an MCP analyzer, change to the upstream commit. |
| D4 | Paper mode has no separate limits. It uses the limits of the real ledger, in its own holds file. | A paper run must show the refusals that a real run would get. | Paper results predict real decisions. Paper spend does not use the real budget. | — |
| D5 | Audit logs are kept indefinitely by default (`max_bytes: 0`, no rotation). | The log is the record of every spend decision and the input for `replay` and `backtest`. Upstream rotation deletes the oldest file. | The file grows by about 1–2 KB per recorded call. It is on the `vault_data` volume, so `docker compose down -v` deletes it (backlog B1). An operator can set rotation in the config; then the oldest file is deleted. | When the size becomes a problem: archive instead of delete. |

## Removal of `lnurl_auth`, 2026-12-03

The `lnurl_auth` tool is removed. It had Phoenixd sign any LNURL challenge that
the caller gave, and Phoenixd cannot tell a login challenge from a vault
operation hash. A host allowlist does not help when the host is the vault
backend. The vault still asks Phoenixd for signatures itself: a login after it
checks the LNURL, and a commit after it checks the operation. The service now
has 20 wallet tools, 25 with the vault. This closes backlog item M2 and the
`lnurl_auth` part of the findings of the first review. The `lnurl_auth` rows of
the [policy engine plan](policy-engine-plan.md) no longer apply.

Verified: unit and MCP tests, including a refused `lnurl_auth` call that sends
no Phoenixd request. Not run: Compose smoke and live E2E (the E2E does not call
this tool).

## Calls to the Safe itself, 2026-12-03

`prepare_batch` accepted a call whose target was the Safe, so the server could
sign a change of owners, threshold, modules, guard or fallback handler. The
vault now refuses such a call (`self_call`): in `prepare` after the login, which
gives the Safe address, and before the prepare request; and again in the
operation validation that runs before `commit` signs.

Verified: unit tests, including a refused batch that sends no prepare request.
Not run: Compose smoke and live E2E. Reading the Safe state on chain stays open
as M4.

## Vault login parameters, 2026-12-03

The vault login failed against real backends: they copy the stream query into
the login LNURL, and the check refused every `_ext_*` parameter. The login now
accepts `_ext_sb_prepare=no` and `_ext_sb_type=userOp`, each at most once.
Other values and parameters are refused, and an operation LNURL may carry none.
The test backend now builds the login LNURL in the same form.

Verified: unit tests, and a login against a local lnurl2evm testnet3 stack.

## Vault checks before signing, 2026-12-04

Changes after a comparison of the checks that run before a signature:

- A decoded LNURL may contain only the characters 0x21 to 0x7E, without a
  backslash. Phoenixd parses the original string, and URL parsers do not agree
  on other characters.
- The Safe parameter `validAfter` must be 0, which is what the backend sends.
- The paymaster of an operation cannot be the Safe itself.
- Before a new Safe and owner key pin is stored, it is written to the audit log
  (`pin.intent`). If that entry cannot be written, no pin is stored and the
  login fails. An entry can remain without a pin when the process stops in
  between or another process stores a pin first.
- The `commit` description, its unsettled results and its errors after a
  signature request say that the operation can still execute, so that preparing
  the same transfer again risks double execution. A signed batch is no longer
  removed when it expires.
- A prepared batch that was signed or paid stays in memory until a restart, also
  after its receipt. After 128 such batches `prepare_batch` is refused. A
  restart does not settle an unsettled operation: reconcile it first. The part
  about completed operations changed later; see
  [Completed vault operations](#completed-vault-operations-2026-12-04).

### Residual risk: the login signature

The login challenge is 32 bytes that the backend chooses. Phoenixd signs it
with the key that also signs vault operations, so the signature is usable as a
Safe owner signature. The client cannot check what the 32 bytes stand for. A
hostile backend can get such a signature through any vault tool, also one that
only reads. The backend holds the other Safe key. The login signature limit
and the `login.intent` audit entry do not prevent this. This is a conclusion
from the code of the client and the backend; no real signature was made to
test it. Only the backend can fix it: separate keys or hosts for logins and
operations, or a login challenge that the client can verify. Until then, do
not keep significant value in the vault.

Verified on 2026-12-04: unit and MCP tests (249), `npm audit --omit=dev`, and
the Compose smoke in a separate project, where `vault_status` with an
unreachable backend failed closed without an audit entry. The recorded live
operation LNURL and the backend login form pass the new character check. Not
run: a live vault flow and live E2E.

## Completed vault operations, 2026-12-04

A completed operation (final receipt, successful or not) kept its prepared batch
until a restart, so 128 settled operations blocked `prepare_batch`. Parallel
`prepare_batch` calls could also pass the limit. Changes:

- The call that gets the final receipt returns it and removes the batch. Calls
  that wait for the same run get the same result.
- The process keeps the identifiers of completed operations, without batch or
  result, until it stops. Later `commit` and `prepare_batch` calls for them are
  refused without an operation signature or payment, also with a new fee
  invoice. A failed `commit.receipt` audit write does not change this.
- The limit of 128 is checked again immediately before a batch is stored.
- Unsettled and signed operations keep their places. Removal of expired
  unsigned batches is unchanged.

Later change, same day: a signed operation with an unpaid fee is removed 35
minutes after prepare, when Phoenixd reports the fee payment as failed, or has no
record of a payment that was never left unresolved. The backend drops an unpaid
operation after about 31 minutes; the signature has no expiry on chain, so a
hostile backend is not covered. `commit` and `prepare_batch` then refuse the
operation. Verified: unit and MCP tests (269). Not run: a live vault flow.

After a restart the identifiers are gone, as the batches are. The result of a
completed operation is no longer available from `commit`: use `get_receipts` and
`audit.jsonl`, which are not guaranteed to hold it.

Verified on 2026-12-04: unit and MCP tests (258), also in the CI Docker step
without a network; `npm audit --omit=dev`; the Compose smoke in a separate
project. In the smoke, Helios first failed to sync (`Checkpoint not in returned
slot`) and passed the `eth_call` after a restart of that service. Not run: a
live vault flow and live E2E.

## HTTP transport, 2026-12-04

Closes backlog item H2. The `mcp` service now serves Streamable HTTP on `/mcp`,
published on `127.0.0.1` only, so a client needs no Docker access, and one
process serves all sessions. Stdio stays the default of the program.

- Each `/mcp` request needs the bearer token from the new secret
  `mcp_auth_token`. SHA-256 digests are compared with `timingSafeEqual`. HTTP
  mode does not start without a token. `GET /health` needs none and returns no
  body.
- `Host` must be in `MCP_ALLOWED_HOSTS`; an `Origin` header must be a loopback
  origin. A body over 1 MiB is refused. At most 16 sessions; 30 minutes idle
  closes one. Transport errors are logged without details.
- Sessions share the Phoenixd and vault clients. The vault is closed on process
  shutdown only. Shutdown refuses new requests and waits up to 120 s for a
  spend tool and 10 s for other calls.
- The Compose `command` sets `MCP_TRANSPORT=http`, so `docker compose exec`
  still starts a separate stdio process with its own vault state.
- New dependency: `@modelcontextprotocol/node` 2.1.2, which brings `hono` and
  `@hono/node-server`.

Accepted limits:

- The listener in the container is on `0.0.0.0`, so containers on the
  `lightning` and `evm` networks can reach it. They need the token.
- The token gives all MCP tools, including the spend tools, without limits
  (M1). It is plain HTTP on loopback.
- A client that does not send `DELETE` keeps its session until it is idle for
  30 minutes. With 16 such sessions, new clients get 503.
- The 120 s wait is shorter than the 5 minute Phoenixd payment timeout. A
  payment that still runs then is reported on stderr; reconcile it.
- Requests of the 2026-07-28 protocol revision have no session and are not
  counted in the session limit.

Verified on 2026-12-04: unit and MCP tests (266), also in the CI Docker step
without a network; `npm audit --omit=dev` (zero); the Compose smoke in a
separate project: 401 without and with a wrong token, 403 for a wrong `Host`
and `Origin`, two sessions with 16 tools and the read calls, listener on
loopback only, `docker compose exec` stdio still answers, exit code 0 on stop.
Not run: live E2E and a live vault flow.

## HTTP tool sets, 2026-12-05

A scheduled job or a read-only client no longer needs the token that can spend.

- Two more secrets, `mcp_tick_token` and `mcp_read_token`. Without a file the
  set does not exist; an empty file or two equal tokens stop the start.
- The token selects the set. Tools outside it are disabled in the server, so
  they are neither listed nor callable. The policy still receives the full tool
  list and judges each call the same way for every token.
- A session answers only the set that opened it; another token gets 404.
- Not a boundary against the host: whoever reads `secrets/` or uses Docker has
  the full token. The 16 session slots are shared, so a holder of a smaller
  token can fill them. The read set shows balances and the payment history.

## DCA strategy, 2026-12-05

A standing purchase that runs without a person or a model: a mandate file of the
operator (read-only mount), a journal in `/data/policy/dca.json`, and a tick
that goes through the same policy as a swap by hand.

- The mandate only narrows. It is read again before the reservation, before the
  signature and before the payment. The pause is checked in the same journal
  change that marks the payment as started.
- At most one purchase per slot. A tick that is not settled blocks the next one
  and is never signed again. Its batch belongs to the strategy: `commit` by
  hand is refused.
- Settled only by a receipt that Helios confirms, or by a failed fee. A revert
  that is not final keeps its budget. After a day a tick is `unknown` and only
  `strategy-resolve` closes it, with an audit entry.
- A review by a second model before the commit found two defects, both fixed
  with a test: settling several ticks kept positions across a cut of the
  journal and could close another tick; a pause stored between the last check
  and the payment was ignored.

Limits:

- No second purchase holds only while the backend sends an operation after
  `signed && paid` and does not take the payment of an expired invoice.
- `min_rate` is static: after a price move the DCA stops on refusals, or the
  floor protects less.
- The tick token cannot change a plan or spend outside the mandate. It is no
  boundary against whoever reads `secrets/`, edits the mandate or runs Docker.
- `valid_until` does not show that a person reads the reports.
- Prepared batches live in memory. After a restart the same operation can be
  repeated only by a new `prepare_batch` by hand with the same calls, if the
  backend returns the same operation.

Verified on 2026-12-05 before the commit:

- Unit and MCP tests in the Docker test stage: 641 pass, 7 skipped (the script
  tests, which pass on the host). Lines of the strategy modules 100%.
- Compose smoke: `mcp` passed (30, 6 and 2 tools for the three tokens, 401
  without one, the tick script fails without a vault). `helios` of the smoke
  project, on a new volume and a public RPC, did not become healthy.
- Live on Sepolia and testnet3 with `confirm: finalized`: three purchases of
  1 USDC through `scripts/strategy-tick.sh`, each for a 10 sat fee, and then
  the skip `budget`. `mcp` was restarted between the first `commit` and its
  final receipt; the next tick answered `open_tick`, and there were three fee
  payments for three ticks. USDC of the vault fell by exactly 3, and WETH rose
  by more than the sum of the `minimumOut`. A purchase closed 16-20 minutes
  after it started, when its block was final. Transactions
  `0x57af09f2f0ef2382d4d66d0df1e3e0a7748d808d37ed0573f0d2d8306bb33553`,
  `0xb92af50909473a5c165cc0d81e5520c33add8ace3c72495dc2c0b18b1ad39fcb` and
  `0x4cd0a26853458c1efccd2d692831375c2bc91e400c33a6ba84763c7aad1cbe65`.

## DCA goal and catch up, 2026-12-05

A goal in the mandate (amount, deadline, priority) lets the tick choose the
amount and the interval of a purchase by code.

- The choice stays inside the rules: not above `max_amount` of the mandate,
  `max_batch` and `ask_above` of the asset, nor what is left of the plan's
  budget; not sooner than `min_interval_minutes`. The cap is never under the
  plan's amount, which the policy still judges. Nothing is chosen above the
  plan without `catch_up: true`.
- The chosen amount is stored in the tick before `commit`. It goes through the
  same quote, policy, `min_rate`, budget reservation and journal as before, and
  recovery takes the stored amount.
- Before the signature and the payment the mandate is read again: a changed
  `goal`, a lowered cap or a passed deadline stops the purchase.
- A revert that is not final is no progress, but its amount is not bought
  again. A review by a second model found this missing before the commit; it
  was fixed with tests.
- The report and its "what if" are estimates. They store nothing and permit
  nothing. No new tool and no new token right.

Limits:

- `catch_up: true` spends faster than the plan, up to the cap per purchase and
  the budgets. The operator who writes the goal accepts that.
- Three refusals by price pause the goal. The series counts refusals at
  `prepare_swap` and at the reservation; a refusal at `commit` stops that
  purchase but does not count.
- The remainder of a `spend` goal is bought exactly, for the full fee in sats.
  A `receive` goal counts `minimumOut`, so more than the goal is received, and
  a small last purchase may be refused.
- The estimate assumes calls on the period, every purchase succeeding, a price
  not under the floor and, with `confirm: finalized`, 15 minutes to finality.

Verified on 2026-12-05 before the commit:

- Unit and MCP tests in the Docker test stage: 723 pass, 7 skipped (the script
  tests, which pass on the host). Lines of `strategy/goal`, `strategy/outlook`,
  the other strategy modules, `server` and `phoenixd/client` 100%, total
  99.61%; branches 97.11%. `npm audit --omit=dev` reports zero
  vulnerabilities. ShellCheck, yamllint, actionlint, hadolint and gitleaks over
  the history find nothing.
- Compose smoke from a copy of the repository: `mcp` and `phoenixd` passed (30,
  2 and 6 tools for the full, tick and read tokens, 401 without one, the tick
  script exits with 1 without a vault).
- Live on Sepolia and testnet3 with `confirm: verified`: a `spend` goal of
  3 USDC, a plan of 0.5 USDC every 7 minutes, `max_amount` 1 USDC,
  `catch_up: true` and a deadline 26 minutes ahead. Purchases of 0.75, 0.5
  (interval cut to 1 minute, after a delayed call), 0.875 and 0.875 USDC, each
  for a 10 sat fee and 4 sat routing, then `goal_reached` before the deadline.
  `mcp` was killed after the first payment had started and before its receipt;
  the next tick answered `open_tick`, a later one settled it as `bought`, and
  there were four payments for four ticks. USDC of the vault fell by exactly 3,
  and WETH rose by more than the sum of the `minimumOut`. Transactions
  `0x7a7bece83528d938a5a0c59d764fc889f5323222498f586ad004191ea377ce7b`,
  `0x5ce9de40658e81b4b4c5327428d6a7e57f1aca1e34e1bd7be21b48a7108d0a9a`,
  `0x74783a583c5a2f22e843535f172ffe010efe62bf506224c59b0b10e8e309b821` and
  `0x7ae4c69df7a8a9c12e5946442c967d390745fe305234fc25fc57ce9b0a1c432c`.

## Release of the spend lock, 2026-12-05

The crash tests could fail with `spend_lock`: releasing the lock returned
before its holder had exited, and a caller could not wait for that. `release`
now resolves when the file is free; both commands and the shutdown wait for it.

Verified before the commit: 724 pass, 7 skipped in the Docker test stage, six
runs in a row; 701 pass, 30 skipped on the host. The running `mcp` was rebuilt,
stopped and started again.

## Chain checks of the vault, 2026-12-04

The vault now reads the Safe state and the deployment through Helios before
`prepare_batch` and before every signature of an unpaid batch, and compares
backend receipts with Helios ([chain checks](../mcp/README.md#chain-checks)).
This closes backlog item M4. The checks have no mode and no setting. The balance
check of the Helios plan was added after them as a policy rule
(`insufficient_balance`), which the mode can pass.

Spike with Helios 0.12.1 on Sepolia, read only:

| Read | Result |
|---|---|
| `web3_clientVersion` | `helios-0.12.1` |
| Lag | latest 31-33 s, finalized about 15 min |
| `eth_getCode`, `eth_getStorageAt` by block number | work |
| `getOwners`, `getThreshold`, `getModulesPaginated`, `balanceOf` | work through `eth_call` |
| SafeProxy runtime code | 171 bytes, part of `PROXY_CODE` |
| `eth_getTransactionReceipt` with logs | works, also about 4100 blocks back |
| Latency | usually up to 1.3 s; the first call up to 8 s |
| State 500 blocks back | refused (proof window); 100 back works |

Not measured: the exact proof and receipt windows, and a stopped head.

Verified: unit and MCP tests with the real `policygate` (395) and `npm audit`;
the Compose smoke in a separate project (401 without the token, `vault_status`
with an unreachable backend fails closed, `safe-state` in the container). Live
reads through Helios: `safe-state` of a deployed Safe (`ok`) and of an
undeployed one, and the receipt check on two operations of the deployed Safe,
with values taken from their own logs (`verified`, `finalized`). Not run: a live
vault flow with a signature or a payment.

## Hardening backlog

Opened 2026-12-03. These items are not done. The [policy engine plan](policy-engine-plan.md)
covers the spending policy (item M3; M1 and M2 are closed). The [Helios verification plan](helios-verification-plan.md)
covers verified EVM state (M4 is closed). The other items are Docker, host and
general hardening. When you close an item, move it to a dated review section
with its verification.

Priority: **High** means that an agent on this host can go around a control
or move funds that no limit covers. **Medium** means that a control is weaker
than it should be. **Low** means defense in depth.

### Host and access

| ID | Priority | Finding | Proposed fix |
|---|---|---|---|
| H1 | High | The agent often runs as a user in the `docker` group. Docker access is root access: a shell command from the agent can read every secret and volume, including `seed.dat`, and can call Phoenixd directly. No control inside the MCP server stops this. The HTTP transport no longer needs Docker, but the host is not changed by the stack. | On the host: (1) create a separate OS user for the agent, not in the `docker` or `sudo` groups; (2) keep the checkout and `secrets/` (`0700`) owned by the operator, and check that the agent user cannot read them; (3) copy only the value of `mcp_auth_token` into the client configuration of that user; (4) connect over HTTP, and remove the `docker compose exec` entry from the client; (5) verify as that user that `docker ps` and `cat secrets/phoenixd_password` fail. H3 still applies: this user can reach the published Phoenixd port, but has no password. |
| H3 | High | Phoenixd publishes its API on `127.0.0.1:9740`, and the full-access password is in `secrets/phoenixd_password`. A host shell can pay with `curl` and go around every MCP check. | Do not publish port 9740 by default. Move the port to a debug override file or a Compose profile. Helios (8545) is read-only, but apply the same rule unless a host tool needs it. |
| H4 | Medium | `secrets/` is `0700`, but its files are `0644`. The directory keeps out other users. It does not keep out an agent that runs as the same user. `secrets/eth_wallet_key` is a private key. | H1 fixes the access. Also keep `eth_wallet_key` out of the default stack: create it only for the `vault-test` profile and delete it after the test. |
| H5 | Medium | Claude Code can read secret files with `Read`, `Grep` and `Glob`, and Bash can run any command. | In the project that uses this MCP: `permissions.deny` for `Read(<path>/secrets/**)` (Claude Code also applies it to `Grep` and `Glob`, best effort), `permissions.ask` for the spend tools, `permissions.allow` for the read tools. Turn on the Bash sandbox and deny the secrets directory and `/var/run/docker.sock`. |
| H6 | Low | Nothing on the host examines the agent's shell commands. | Install PolicyApprovalGate (nobuo-miura, MIT) as a Claude Code PreToolUse hook: `sensitive_paths` for `secrets/`, deny rules for direct Phoenixd spend endpoints, `docker exec`/`run`/`cp` and `docker volume rm`, and `protected_paths` for `docker-compose.yml` and the policy file. It examines only shell and file tools, never MCP calls, and text rules can be avoided. It prevents mistakes. It is not a boundary. |

### Container and network

| ID | Priority | Finding | Proposed fix |
|---|---|---|---|
| C1 | Medium | The `lightning` and `evm` networks are not `internal`. The `mcp` container can open connections to any host. A compromised dependency can send the Phoenixd password out. | Put `mcp` only on internal networks. Give it the vault backend through an egress proxy with a host allowlist (the `SATSBRIDGE_URL` host only). Phoenixd and Helios still need the internet, so they keep their own egress network. |
| C2 | Medium | All tools use the full-access Phoenixd password. A bug in a read tool can reach a spend endpoint. | Use a second client with the limited-access password for the read tools. First, list the endpoints that accept it in Phoenixd 0.9.3 `Api.kt`. |
| C3 | Low | No resource limits. A loop in a tool or a large upstream response can use all memory or processes. | Set `pids_limit`, `mem_limit` and `cpus` on `mcp`, `phoenixd` and `helios`. Measure normal use first. |
| C4 | Low | Phoenixd response bodies are read without a size limit (second review, finding 7, accepted). | Add a limit if Phoenixd ever runs on another host. No change while it is local. |

### MCP service

| ID | Priority | Finding | Proposed fix |
|---|---|---|---|

### Backups

| ID | Priority | Finding | Proposed fix |
|---|---|---|---|
| B1 | Medium | The audit logs, the Safe identity pin and the policy holds are on the `vault_data` volume. `docker compose down -v` deletes them, and there is no backup. Audit logs are kept indefinitely (D5), so their loss is a loss of records. | Document a backup of `vault_data` (and of the Phoenixd volume, which holds `seed.dat`). Deny `down -v` on the host (H6). Consider a bind mount on the host for `/data/policy`. |

### Supply chain

| ID | Priority | Finding | Proposed fix |
|---|---|---|---|
| S1 | Low | No operating-system vulnerability scan of the images (first review). | Run an image scanner on each digest change, by hand or in a scheduled job. Keep the per-push CI job cheap. |

### Future script or trading engine

| ID | Priority | Finding | Proposed fix |
|---|---|---|---|
| F1 | High, before it ships | A script engine runs code that the agent writes. No hook or static check can examine such code completely. | Stage 4 of the plan. Run scripts in a separate container with no secrets, no network (or only a read-only price feed), a read-only root, `cap_drop: [ALL]`, and limits on CPU time, memory and processes. Scripts output order intents as data. Only the MCP guard can sign or pay. |

## Payment tools removed, 2026-12-04

`pay_offer`, `pay_lightning_address`, `pay_on_chain` and `bump_fee` are removed
from the server and the Phoenixd client, ahead of the spending policy. The only
tools that spend are `pay_invoice` and `commit`, still without limits. The live
E2E script no longer pays offers, Lightning addresses or on-chain. Offers can
still be created and decoded, and history still shows earlier on-chain records.
The test file timeout is now 60 s: the vault tests passed 20 s on a loaded host.
Verified: unit and MCP tests (250), also in the Docker test step. Not run: live
E2E.

## Spending policy, 2026-12-04

Stage 1 of the [policy engine plan](policy-engine-plan.md). Each tool call is
judged by `policygate`, built into the image from a pinned commit of the
SatsBridge fork. See the [MCP guide](../mcp/README.md#operator-policy).

| Item | State | How |
|---|---|---|
| M1 | Closed | Per-payment, session and 24 h wallet limits; `duplicate_hash` against the Phoenixd status and the holds file; one spending process (`flock`). |
| M2 | Closed | `lnurl_auth` was removed (see above); the policy tool table refuses a tool that it does not name. |

This replaces the statements in earlier sections that the spend tools and the
MCP token have no limits.

Accepted limits:

- The limits are testnet values (D2).
- H1 and H3 are open: Docker access or the Phoenixd password goes around the
  policy.
- The session budget resets with the process. The wallet daily budget is the
  protection.
- The EVM side of a vault batch is not judged; only its Lightning fee (M3).
- `policy-holds release` takes the spend lock, so it works only while `mcp` is
  stopped. `list` always works.
- Paper daily spend counts paper holds of 24 h only, not the Phoenixd history.
- A `commit` that finds a hold of a direct `pay_invoice` for the same hash does
  not change it.
- An intent record is written for `write` tools too; without it they are
  refused.


Verified on 2026-12-04: unit and MCP tests, 309 pass with the real
`policygate` in the Docker test stage (99.42% lines, 95.91% branches);
gitleaks on the history. Compose smoke with fresh volumes in a separate
project: 401 without and with a wrong token; 22 tools; read calls,
`create_offer`, `create_invoice` with `descriptionHash`; `get_policy` in
`enforce`; `max_amount` and `max_payment` refusals with an empty
`list_outgoing`; a second stdio process cannot spend (spend lock);
`check-config`; audit file mode `0600`; `policy-holds list`; `report`;
`replay` without mismatches; Helios `1.4.1`; unreachable vault backend fails
closed; UID 1000, read-only root, no capabilities, exit code 0 on stop.

Live checks on 2026-12-04, against the running `mcp` service with the default
policy in `enforce`. The payee was the testnet3 wallet of the local lnurl2evm
stack, because the `phoenixd-peer` volume and secrets no longer exist.

- `pay_invoice` of 10 sat: 4 sat routing fee, `get_outgoing_by_hash`
  `succeeded`, the payee records 10 sat received. The hold settled at 14 sat
  and `get_policy` shows it in the spent sums.
- `pay_invoice` of 101 sat: `max_payment`, `get_outgoing_by_hash` `none`, no
  new row in `list_outgoing`.
- `replay` of the audit log: no mismatches.

Not run: receiving a live payment (the payee has no channel and cannot pay),
the `e2e` runner `mcp/e2e/payments.mjs` with its new steps, and a live vault
flow.

## EVM policy of the vault, 2026-12-04

Stage 2 of the [policy engine plan](policy-engine-plan.md), without approval.
`policygate` (fork commit `0c83ad1`) judges each call of `prepare_batch` and
`commit`. See the [EVM rules](../mcp/README.md#evm-rules). This replaces the
statements in earlier sections that the EVM side of a batch is not judged.

| Item | State | How |
|---|---|---|
| M3 | Closed | Recipient and contract lists (empty by default), per-asset limits for a batch and for 24 hours of signatures, no raw calls by default, `approve` and `transferFrom` refused, gas caps from the policy. |

Accepted limits:

- With `allow_raw_calls`, only the target and the native value of a raw call are
  checked. It can still spend tokens or grant rights.
- The 24-hour limit bounds signatures that were requested, not what executes.
  A signed operation has no expiry.
- The rules judge the calls that this server signs. They do not stop the backend
  (see the login signature finding) or a process that goes around the server.
- `ask` rules are still refusals.

Verified on 2026-12-04: unit and MCP tests, 336 pass with the real
`policygate` in the Docker test stage (99.46% lines, 96.19% branches).
`npm audit --omit=dev` reports zero vulnerabilities. Compose smoke with fresh
volumes in a separate project, from a copy of the repository: passed. Not run:
live E2E and the live vault flow.

## Approval of spends, 2026-12-04

`policygate` (fork commit `96919d9`) can answer `ask` for a payment over
`ask_above_sat` or a batch over `ask_above` of an asset; the server puts the
question to the user through MCP elicitation. See
[approval](../mcp/README.md#approval). This replaces the statement above that
`ask` rules are refusals.

Accepted limits:

- An approval is an answer of the client. The client or a hook in it can answer
  by itself; the limits are the control.
- Only clients of the 2026-07-28 revision are asked.
- Neither threshold is set by default.

Client check: Claude Code 2.1.336 uses the 2026-07-28 revision over HTTP and
stdio and declares form elicitation; `claude -p` cancels the question.

Verified on 2026-12-04: unit and MCP tests, 358 pass with the real
`policygate` in the Docker test stage (99.48% lines, 96.37% branches).
`npm audit --omit=dev` reports zero vulnerabilities. Compose smoke with fresh
volumes in a separate project, from a copy of the repository: passed, `replay`
without differences. In the same stack, with `ask_above_sat: 1`, a
`pay_invoice` of `claude -p` ended in `approval_declined`; the log holds the ask
and the refusal. Not run: the dialog of an interactive client, live E2E and the
live vault flow.

## Token balances and the registry, 2026-12-04

`get_vault_balance` now reads ETH and ERC-20 of the Safe through Helios at one
latest block instead of native ETH at the finalized one, with symbol and
decimals from an operator file mounted read-only
([balances](../mcp/README.md#balances)). No tool writes the registry, it grants
no rights, and the policy guard does not read it.

Accepted limits:

- Helios proves state, not that a token is honest: a balance is what the
  contract answers.
- The block is the optimistic head; a reorg is possible.
- A caller can make the server read `balanceOf` and `decimals` of up to 10
  addresses of its choice. Only numbers are accepted; `symbol` is never read.
- `get_policy` shows the registry without a check against the chain.

The USDC and WETH entries were checked on 2026-12-04 against the Circle and
Uniswap address lists and through Helios (code, symbol, decimals).

## Swaps, 2026-12-04

New tool `prepare_swap` and, in `policygate` (fork commit `33b6244`), a swap
class for Uniswap v3 on Sepolia. See [swaps](../mcp/README.md#swaps).

| Risk | Control |
|---|---|
| The agent builds hostile calldata | The server builds it; the policy rebuilds it from the parsed fields and compares byte for byte, also for hand-built batches. |
| Another call to the router (before: possible with raw calls on) | `router_call_forbidden`, whatever the raw settings. |
| Leftover rights or native coin on the router | `approve` exactly `amountIn` and `approve(0)` after it, or `refundETH`. |
| Output sent elsewhere | The recipient is fixed to the caller, the Safe. |
| Weak or stale floor | A fresh Helios quote at `prepare` and at `commit`, `max_slippage_bps`, `min_rate`, a deadline of at most 20 minutes. |
| Volume | `max_batch`, `max_daily` and `ask_above` of the input asset. |

Accepted limits:

- Without a price source the quote is from the same pool: only the static
  `min_rate` guards against a bad pool.
- Helios proves state; `latest` is optimistic and about a minute behind.
- Public mempool: sandwiching is bounded by the floor. A revert still spends
  the fee.
- The quote reads of one call are not rate limited; up to 20 swaps of a batch
  are quoted at once.
- A receipt does not prove the received amount.

Server-side review of the change: the new inputs are two addresses, a decimal
amount and a bounded integer, all strict schemas; no key, credential or URL is
added; the quoter and router are constants; a failed or unknown quote error
cancels the plan, and at `commit` leaves no quote, which the policy refuses.

Verified on 2026-12-04: unit and MCP tests, 461 pass with the real
`policygate` in the Docker test stage (99.56% lines, 96.77% branches).
`npm audit --omit=dev` reports zero vulnerabilities. Compose smoke with fresh
volumes in a separate project, from a copy of the repository: passed, with
quotes through the real Helios.

The calls of the server ran once on a local anvil fork of Sepolia, without
keys or spends: both input kinds executed on the real router, the output
reached the caller, and the router allowance and the router balance were 0
afterwards. **Partial fill is not verified by execution:** every input that the
fork could process was consumed in full, and a larger one did not finish. The
cleanup calls rest on the pool and router code.

Live on 2026-12-04, Sepolia and testnet3, with the swaps of
`mcp/policygate.e2e.yaml`: USDC to WETH and native to USDC were committed, each
for a 10 sat fee. The Safe received the quoted output, the router allowance of
the Safe and the router ETH balance were 0, and both receipts were verified
against Helios. A `min_rate` above the quote gave `swap_rate_below_floor`. With
`slippageBps` at the ceiling a price that rose between `prepare` and `commit`
gave `swap_floor_too_low`, with nothing signed or paid. The native daily limit
of that policy was raised in a temporary copy for one swap, because an earlier
transfer of the day had used it.

## Funding summary, receipt effects and stdio bridge, 2026-12-04

New: `get_funding_info` and the funding warning of `create_invoice`, the
`effect` of a verified receipt, a `userOpHash` and `limit` filter of
`get_receipts`, a wait for the chain check within `commit`, the stdio bridge
`dist/bridge.js`, the desktop bundle `mcp/mcpb` and `scripts/connect-stdio.sh`.
The bridge keeps the bearer token inside the `mcp` container; no client
configuration holds it. This changes row 9 of the second review: HTTP and the
stdio bridge are adopted.

Verified on 2026-12-04 before the push: 509 tests in the Docker test stage, the
4 script tests on the host (the image has no bash), live `get_funding_info` and
`get_receipts` through the bundle, and `vault_status` on the running stack.

Verified on 2026-12-04 after the push, with two tests added for the
LNURL-auth request of the Phoenixd client:

- Unit and MCP tests in the Docker test stage: 516 pass, 4 skipped (the script
  tests, which pass on the host). Lines: `phoenixd/client`, `server` and the
  vault modules 100%, total 99.56%; branches 96.4%. `npm audit --omit=dev`
  reports zero vulnerabilities. gitleaks over the history finds nothing.
- Compose smoke from a copy of the repository, with its own project, secrets,
  volumes, ports and image names: passed. `dist/bridge.js --check` answers with
  25 tools. `scripts/build-mcpb.sh` builds a bundle of the manifest and the
  launcher.
- Live on Sepolia and testnet3, one swap of 0.1 USDC to WETH: the fee was
  10 sat and 4 sat routing. One `commit` with `waitMs` 60000 returned
  `committed`, `verified: true` and an `effect` with both token transfers.
  `get_receipts` with the `userOpHash` returned the same row, and the vault
  balances changed by the amounts of the `effect` (transaction
  `0x81f20f58aae284075b622d6bc6b9c94e6f903dbf62e9e23395350dc334bc41f2`).
- An earlier `commit` of the same swap, made after its deadline, got
  `swap_deadline`; nothing was paid. The first `prepare_swap` of the run got
  `evm_state_unavailable`; the next call succeeded.
