# Testing specification

This document tells you how to test the Firebird MCP service and the stack.
It gives the test levels, the commands, the pass criteria and the costs.
Dated results are in the [security and verification log](mcp-security-review.md).

## Test levels

| Level | Command | Network | Spends funds | Run it |
|---|---|---|---|---|
| 1. Unit and MCP | `cd mcp && npm ci --ignore-scripts && npm test` | None | No | Each change |
| 2. CI | `.github/workflows/lint.yml` | GitHub runner | No | Each push |
| 3. Compose smoke | See [Compose smoke](#3-compose-smoke) | Testnet3, Sepolia | No | Each change to the image, Compose or scripts |
| 4. Live Lightning E2E | `docker compose --profile e2e run --rm --build mcp-e2e` | Testnet3 | About 30 sat routing fees; amounts move between the test wallets | Each change to a payment tool |
| 5. Ethereum CLI | `docker compose --profile vault-test run --rm eth-wallet ...` | Sepolia | Only `send` | Each change to the CLI |
| 6. Live vault flow | Manual steps in the [README](../README.md#ethereum-vault-test-profile) | Testnet3, Sepolia | Yes | When an lnurl2evm testnet3 deployment is available |
| 7. phoenixd fork vs stock | `docker compose build phoenixd mcp && scripts/compare-phoenixd.sh` | Testnet3, lnurl2evm vault | No (LNURL-auth logins only) | Each change of `PHOENIXD_COMMIT`; results in [phoenixd-fork-verification.md](phoenixd-fork-verification.md) |

## 1. Unit and MCP tests

Use Node 24. The test command compiles TypeScript, then runs
`tests/*.test.mjs` with Node's test runner and V8 coverage over `dist/`.

| File | Scope |
|---|---|
| `tests/client.test.mjs` | Phoenixd HTTP client against a stubbed `fetch`: request paths, form bodies, authentication, redirects, timeouts, response schemas, unit conversion, removal of preimages and invoices, and the three payment outcomes. |
| `tests/server.test.mjs` | The real MCP server over an in-memory transport against a local fake Phoenixd: discovery, hints, instructions, each wallet tool, input refusal before any request, and error messages. |
| `tests/http.test.mjs` | The HTTP transport on a loopback port with fake clients: token, Host and Origin refusals, body and session limits, idle close, shared vault across sessions, both protocol revisions, shutdown waits and settings. |
| `tests/vault-*.test.mjs`, `tests/fixtures/` | Vault login, identity pin, operation checks, fee invoice checks, commit recovery, completed operations, the prepared batch limit and receipts against a local fake lnurl2evm. |
| `tests/vault-chain.test.mjs`, `tests/fixtures/chain.mjs` | Safe state, deployment, freshness, RPC failures and receipt verification against a fake Helios. |
| `tests/eth-wallet.test.mjs` | Sepolia CLI against a local JSON-RPC fixture. |
| `tests/rpc-filter.test.mjs` | The temporary execution RPC filter against a local fake upstream: what it removes, byte-for-byte pass-through, errors without the URL. |
| `tests/e2e-receipt.test.mjs` | The receipt check that the live E2E uses. |
| `tests/policy-engine.test.mjs`, `tests/policy-guard.test.mjs`, `tests/policy-edges.test.mjs` | The `policygate` adapter and its failures, modes, holds, budgets, spend lock, restore and `policy-holds`, with a stub binary and a fake Phoenixd. |
| `tests/approval.test.mjs` | Approval with a fake client of the 2026-07-28 revision and a stub engine: accept, decline, cancel, a late, repeated or unknown answer, a changed operation, a client that cannot be asked, `paper` and `observe`. |
| `tests/evm.test.mjs` | The `transfer` form, the EVM snapshots, the EVM permission journal and the EVM part of `get_policy`, with a stub engine and a fake vault. |
| `tests/policy-evm-binary.test.mjs` | The real `policygate`, server and vault against a fake lnurl2evm: refusal before the backend, a held transfer, a policy tightened after `prepare_batch`, two commits against one daily budget, a batch above `ask_above`, `replay`. |
| `tests/swap.test.mjs`, `tests/swap-binary.test.mjs` | Swap calldata against the vectors shared with the policy engine, quotes against a fake Helios, and swaps through the real `policygate`: refusals, quotes again at `commit`, holds, `replay`. |
| `tests/vault-balance.test.mjs`, `tests/policy-balance.test.mjs` | The balances read through Helios (one block, failures, hangs) and when the guard reads them. |
| `tests/strategy-mandate.test.mjs`, `tests/strategy-journal.test.mjs` | The DCA mandate file and its checks, the example mandate, and the journal: sums, reservations, pauses, `unknown`, cutting and a damaged file. |
| `tests/strategy-dca.test.mjs`, `tests/strategy-report.test.mjs`, `tests/strategy-vault.test.mjs`, `tests/fixtures/dca.mjs` | The DCA tick over the real vault client and guard: a crash after each step, every recovery row, pauses and skips, changes during a tick, paper, batches that only the strategy commits, and the report with balances read without a login. |
| `tests/strategy-goal.test.mjs`, `tests/strategy-outlook.test.mjs` | The goal of a DCA: slots, amounts, caps and priorities, then conflicts, options and their order, the price gap, the sats that are left and "what if". |
| `tests/strategy-goal-tick.test.mjs` | The tick under a goal: catch up and its caps, a goal changed or a deadline passed during a tick, recovery with the stored amount, the remainder, `goal_reached`, `goal_held` while reverts that are not final cover the rest, and the pauses `rate` and `deadline`. |
| `tests/strategy-binary.test.mjs`, `tests/strategy-resolve.test.mjs`, `tests/strategy-tick.test.mjs` | The strategy tools behind the real `policygate` (purchase, `replay`, an approval that cannot be asked, paper), the `strategy-resolve` command, and `scripts/strategy-tick.sh` against the HTTP server (needs bash and curl; skipped in the Docker test stage). |
| `tests/bridge.test.mjs`, `tests/mcpb.test.mjs` | The stdio bridge against a real HTTP server and a raw one (sessions, lost and refused answers, `--check`), and the desktop bundle with a fake `docker`. |
| `tests/client-config.test.mjs`, `tests/connect-stdio.test.mjs` | The verdict on a client's `firebird` entry without its secrets, and `scripts/connect-stdio.sh` with fake `docker` and clients. The script tests need bash and are skipped in the Docker test stage. |
| `tests/funding.test.mjs` | The minimum deposit and the warnings of a receiving invoice, with a fake Phoenixd. |
| `tests/tokens.test.mjs`, `tests/vault-holdings.test.mjs` | The token registry and `get_vault_balance`: one block, the set of tokens, error rows, a hanging token, a broken registry and no read of `symbol`. |
| `tests/policy-lock.test.mjs` | The spend lock: one holder, and `release` resolves once the file is free. |
| `tests/policy-config.test.mjs` | Both policy files name every registered tool. |
| `tests/policy-binary.test.mjs` | The real `policygate` behind the real server. |

`tests/policy-binary.test.mjs` and `tests/policy-evm-binary.test.mjs` need a
`policygate` binary. They take
`POLICYGATE_BIN`, then `/usr/local/bin/policygate` (present in the Docker test
stage), then builds one with Go from the fork sources in `POLICYGATE_SRC`.
Without any of these the tests of the two binary files are skipped with a message:

```bash
POLICYGATE_SRC=../../PolicyApprovalGate npm test
```

The Go tests of the fork run in the image build; a failure stops the build.

Pass criteria:

- All tests pass.
- Line coverage of `dist/phoenixd/client.js`, `dist/server.js` and the vault
  modules stays at 100%. The total stays at or above 99% lines and 94%
  branches.
- `npm audit --omit=dev` reports zero vulnerabilities.

### Required cases for each wallet tool

Each new or changed tool must have these tests:

1. **Discovery.** The tool is in `tools/list` with the correct hint level:
   read (`readOnlyHint`), write (no hint), or spend (`destructiveHint`).
2. **Request.** One authenticated request to the correct path and method,
   with the expected form body or query.
3. **Policy.** The tool has an entry in both policy files, with the correct
   kind. A refused call sends no request.
4. **Input refusal.** Invalid input fails before any request: wrong types,
   bounds, path characters, unknown fields (`sendAll`, `webhookUrl`), and
   phoenixd limits (description length, description or hash).
5. **Redaction.** No preimage, invoice, payer key or blinded path in the
   result. Counterparty text is one plain line.
6. **Errors.** An upstream error body never reaches the MCP result.

A spend tool must also have:

7. **Success, failure, unknown.** Success shape, explicit phoenixd failure,
   and an unknown outcome for a timeout, dropped connection, HTTP error and
   unrecognized body. The request is sent once.
8. **Reconciliation text.** The unknown-outcome message names the lookup
   for that tool: `get_outgoing_by_hash`.

## 2. CI

One job: gitleaks (full history), yamllint, actionlint, ShellCheck, hadolint,
`docker compose config` for the default, `e2e` and `vault-test` profiles, and
level 1 in the pinned Node image with `--network none`.

Run the same checks on the host before you push. On NixOS:

```bash
nix shell nixpkgs#shellcheck nixpkgs#yamllint nixpkgs#actionlint nixpkgs#gitleaks
git ls-files -z '*.sh' | xargs -0 shellcheck
yamllint --strict . && actionlint
gitleaks git --no-banner --redact .
docker run --rm -i hadolint/hadolint < mcp/Dockerfile
docker build --target build -t firebird-mcp-test ./mcp
docker run --rm --network none -v "$PWD/mcp/tests:/app/tests:ro" \
  -v "$PWD/mcp/e2e:/app/e2e:ro" \
  -v "$PWD/mcp/policygate.yaml:/app/policygate.yaml:ro" \
  -v "$PWD/mcp/tokens.yaml:/app/tokens.yaml:ro" \
  -v "$PWD/mcp/policygate.e2e.yaml:/app/policygate.e2e.yaml:ro" \
  -v "$PWD/mcp/mcpb:/app/mcpb:ro" -v "$PWD/strategy:/strategy:ro" \
  firebird-mcp-test npm test
```

## 3. Compose smoke

Use a separate project name, new volumes and free host ports, so that the
smoke stack does not touch the running wallet:

```bash
export PHOENIXD_LISTEN_PORT=19740 HELIOS_LISTEN_PORT=18545 MCP_LISTEN_PORT=18790
docker compose -p firebird-smoke -f docker-compose.yml up -d --build --wait phoenixd helios mcp
# Connect an MCP client to http://127.0.0.1:18790/mcp with the bearer token
# from secrets/mcp_auth_token.
docker compose -p firebird-smoke -f docker-compose.yml --profile e2e --profile vault-test down -v
```

The build replaces the local image tags. To keep the images of a running stack,
run the smoke from a copy of the repository, with its own secrets and other
image names in an extra Compose file.

Pass criteria:

- Initialization over HTTP returns the server instructions. Without a token,
  or with a wrong one, the answer is 401.
- With `secrets/mcp_read_token`, `tools/list` returns the six read tools; with
  `secrets/mcp_tick_token` it returns `strategy_tick` and `strategy_report`.
- `ss -ltn` shows the published ports on `127.0.0.1` only.
- `docker compose exec -T mcp node dist/index.js` still answers over stdio.
- `tools/list` returns 30 tools. Without `SATSBRIDGE_URL`, `vault_status`,
  `deploy_vault` and `strategy_report` answer that the vault is not configured.
- `scripts/strategy-tick.sh` with the smoke port exits with 1 and prints that
  the vault is not configured.
- Read tools work on the new wallet: `get_info` (chain `testnet3`),
  `get_balance`, `get_swap_in_address`, `list_outgoing`, `list_incoming`
  (empty), `get_incoming_by_hash` (`unknown`), `get_outgoing_by_hash`
  (`none`), `get_outgoing_by_id` (`none`).
- `create_offer` with `decode_offer`, and `create_invoice` with
  `descriptionHash`, succeed.
- `get_policy` shows mode `enforce`, the limits of `mcp/policygate.yaml` and
  `spend_enabled: true`.
- `get_policy` shows the `evm` section with empty `recipients` and
  `contracts`, and `spent` as `{}`.
- `prepare_batch` of a transfer gets `recipient_not_allowed`.
- Without `SATSBRIDGE_URL`, `prepare_swap` answers that the vault is not
  configured, and `get_policy` shows no `swaps`.
- Inside `mcp`, `planSwap` of `dist/vault/swap.js` against `http://helios:8545`
  quotes USDC to WETH and native to USDC, and answers `no_swap_route` for a
  token without a pool. Nothing is signed.
- `create_invoice` over `max_amount_sat` gets `max_amount`. `pay_invoice` for
  an own invoice over `max_payment_sat` gets `max_payment`, and
  `list_outgoing` stays empty.
- `policygate check-config` accepts the mounted config; `/data/policy/audit.jsonl`
  has mode `0600`; `policy-holds list` answers.
- With `SATSBRIDGE_URL` set to an unreachable host, `vault_status` fails
  closed. No audit entry, login signature or payment occurs.
- `docker inspect`: UID 1000, read-only root, all capabilities dropped,
  `no-new-privileges`, only the loopback port, zero restarts. `docker compose
  stop mcp` exits with code 0.
- Helios answers the verified `eth_call` in the README with `1.4.1`.
- `down -v` removes all smoke containers and volumes.

An unreachable vault backend makes `vault_status` wait for the 75-second
login timeout. Give the smoke client a timeout longer than that.

## 4. Live Lightning E2E

The `e2e` profile starts `phoenixd-peer`, a second testnet3 wallet with its
own seed and secrets. The server runs in `enforce` mode with
`mcp/policygate.e2e.yaml`; its holds and audit are in memory (`tmpfs`). The runner `mcp/e2e/payments.mjs` starts the real MCP
executable over stdio in the production image. It uses the peer's API
directly as the counterparty.

Preparation (once): see the
[README](../README.md#live-payment-e2e-profile). Both wallets need a channel
and spendable balance.

Steps and pass criteria. `A` is `E2E_AMOUNT_SAT` (default 10).

| # | Step | Pass criteria |
|---|---|---|
| 1 | `tools/list`, `get_policy` | All payment tools are present. Mode `enforce`, spending enabled, `A` is at most `max_payment_sat`. |
| 2 | `get_incoming_by_hash` for an unknown hash | `unknown` |
| 3 | `decode_invoice`, then `pay_invoice` for a peer invoice | Chain, hash, amount and description match. Payment succeeds without a preimage. `get_outgoing_by_hash` gives `succeeded` and `sentSat = A + fee`. The peer has a paid incoming record for `A`. |
| 4 | `create_invoice`; the peer pays it | Before: `pending` with a future `expiresAt`. After: `paid` with `receivedSat = A`. |
| 5 | `create_offer` with an amount; `decode_offer` | Chain, amount and description match. |
| 6 | `create_invoice` with `descriptionHash` and `externalId`; the peer pays it | `list_incoming` with the external ID shows one unpaid row, then one paid row with `receivedSat = A`, without preimage or invoice. |
| 7 | `pay_invoice` for a peer invoice of `max_payment_sat + 1` | Error with code `max_payment`. `get_outgoing_by_hash` gives `none`, and `list_outgoing` has the same rows as before. |

The runner prints each payment hash before it pays. Any failure gives a nonzero
exit status.

## 5. Ethereum CLI

```bash
docker compose --profile vault-test run --rm eth-wallet status
docker compose --profile vault-test run --rm eth-wallet vault 0xD77Ae6d44C6f3808D8253cfCA836efBF12743689
docker compose --profile vault-test run --rm eth-wallet send 0xbad 1   # must exit 1
```

Pass criteria: chain 11155111; the recorded Safe has two owners and
threshold 2; invalid input exits 1 before the key is opened.

## 6. Live vault flow

Needs a reachable lnurl2evm testnet3 deployment (`SATSBRIDGE_INSTANCE=sepolia`)
and Sepolia ETH. Follow the README steps.

Swaps, each spend only with the consent of the owner, with the `swaps` of
`mcp/policygate.e2e.yaml` (run on 2026-12-04):

| # | Step | Pass criteria |
|---|---|---|
| 1 | `prepare_swap` USDC to WETH, no `commit` | Three calls, `minimumOut` under `expectedOut`. |
| 2 | The same with `min_rate` raised above the quote | `swap_rate_below_floor`; nothing is prepared. |
| 3 | `commit` of a USDC to WETH swap | `committed`; `get_vault_balance` shows at least `minimumOut` more WETH; the router allowance of USDC is 0. |
| 4 | `commit` of a native to USDC swap | `committed`; USDC grew by at least `minimumOut`. |

## Recovery after a failed live run

1. Do not run the test again at once.
2. For each printed payment hash, call `get_outgoing_by_hash` on the sender.
3. Start a new run only when no payment of the failed run is `pending`.
