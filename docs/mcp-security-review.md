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
CLI), Compose, the secrets script and CI. Comparison: `../satsbridge-mcp` at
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
