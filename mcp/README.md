# Phoenixd MCP

This service exposes twelve Phoenixd operations over MCP stdio. It uses the
wallet already defined in the root Compose file. The intended deployment is
one trusted local operator on the existing Bitcoin testnet3 stack.

## Source

`src/phoenixd/client.ts` is adapted from `../satsbridge-mcp` at commit
`483fd9801fe38f62bb149851425a92b86b21730b`. It keeps the response schemas,
HTTP Basic authentication, request deadlines, payment outcome distinctions,
payment status lookup and history redaction. The standalone client removes
the source project's in-flight tracking hook and rejects HTTP redirects.
The MCP registration and stdio entry point are local to this service.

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

Run `npm ci --ignore-scripts` and `npm test` in this directory with Node 24.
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
the `mcp-e2e` runner. See the root README for initialization and funding commands.
The runner tests real stdio MCP payments and receiving invoices against two
deployed Phoenixd nodes, then checks the sender and receiver records by hash.
It uses the production image, the real MCP entry point and independent wallet
secrets. The test runner mounts only the E2E scripts and API credentials.

The peer is initialized locally with a persistent test-only wallet. Both
wallets currently have zero spendable sats and no channels. Initialization
passed against both deployed nodes. The payment test exited nonzero with the
funding requirement. Live settlement remains pending testnet3 funding.

Receipt fields and units were checked against the pinned Phoenixd release.
[Phoenixd 0.9.3 serializers](https://github.com/ACINQ/phoenixd/blob/v0.9.3/src/commonMain/kotlin/fr/acinq/phoenixd/json/JsonSerializers.kt)
