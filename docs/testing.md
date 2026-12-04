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
| 5. Live on-chain E2E | Level 4 with `E2E_ONCHAIN_SAT` | Testnet3 | Amount plus mining fees | Each change to `pay_on_chain` or `bump_fee` |
| 6. Ethereum CLI | `docker compose --profile vault-test run --rm eth-wallet ...` | Sepolia | Only `send` | Each change to the CLI |
| 7. Live vault flow | Manual steps in the [README](../README.md#ethereum-vault-test-profile) | Testnet3, Sepolia | Yes | When an lnurl2evm testnet3 deployment is available |

## 1. Unit and MCP tests

Use Node 24. The test command compiles TypeScript, then runs
`tests/*.test.mjs` with Node's test runner and V8 coverage over `dist/`.

| File | Scope |
|---|---|
| `tests/client.test.mjs` | Phoenixd HTTP client against a stubbed `fetch`: request paths, form bodies, authentication, redirects, timeouts, response schemas, unit conversion, removal of preimages and invoices, and the three payment outcomes. |
| `tests/server.test.mjs` | The real MCP server over an in-memory transport against a local fake Phoenixd: discovery, hints, instructions, each wallet tool, input refusal before any request, and error messages. |
| `tests/vault-*.test.mjs`, `tests/fixtures/` | Vault login, identity pin, operation checks, fee invoice checks, commit recovery, completed operations, the prepared batch limit and receipts against a local fake lnurl2evm. |
| `tests/eth-wallet.test.mjs` | Sepolia CLI against a local JSON-RPC fixture. |
| `tests/rpc-filter.test.mjs` | The temporary execution RPC filter against a local fake upstream: what it removes, byte-for-byte pass-through, errors without the URL. |
| `tests/e2e-receipt.test.mjs` | The receipt check that the live E2E uses. |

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
3. **Input refusal.** Invalid input fails before any request: wrong types,
   bounds, path characters, unknown fields (`sendAll`, `webhookUrl`), and
   phoenixd limits (description length, description or hash).
4. **Redaction.** No preimage, invoice, payer key or blinded path in the
   result. Counterparty text is one plain line.
5. **Errors.** An upstream error body never reaches the MCP result.

A spend tool must also have:

6. **Success, failure, unknown.** Success shape, explicit phoenixd failure,
   and an unknown outcome for a timeout, dropped connection, HTTP error and
   unrecognized body. The request is sent once.
7. **Reconciliation text.** The unknown-outcome message names the lookup
   for that tool: `get_outgoing_by_hash` (invoice), `list_outgoing` (offer,
   Lightning address), or a `splice_out`/`splice_cpfp` row (on-chain).

On-chain tools must also read plain-text bodies as text. A transaction ID
with only digits must stay a string. A refusal must say that nothing was
published.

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
  -v "$PWD/mcp/e2e:/app/e2e:ro" firebird-mcp-test npm test
```

## 3. Compose smoke

Use a separate project name, new volumes and free host ports, so that the
smoke stack does not touch the running wallet:

```bash
export PHOENIXD_LISTEN_PORT=19740 HELIOS_LISTEN_PORT=18545
docker compose -p firebird-smoke up -d --build --wait phoenixd helios mcp
# Connect an MCP client with:
#   docker compose -p firebird-smoke exec -T mcp node dist/index.js
docker compose -p firebird-smoke --profile e2e --profile vault-test down -v
```

Pass criteria:

- Initialization returns the server instructions.
- `tools/list` returns 20 tools, or 25 with `SATSBRIDGE_URL` set.
- Read tools work on the new wallet: `get_info` (chain `testnet3`),
  `get_balance`, `get_swap_in_address`, `list_outgoing`, `list_incoming`
  (empty), `get_incoming_by_hash` (`unknown`), `get_outgoing_by_hash`
  (`none`), `get_outgoing_by_id` (`none`).
- `create_offer` with `decode_offer`, and `create_invoice` with
  `descriptionHash`, succeed.
- With no channel, `pay_on_chain` and `bump_fee` return "Nothing was
  published. Reason: no channel available". A mainnet address returns
  "Invalid address".
- With `SATSBRIDGE_URL` set to an unreachable host, `vault_status` fails
  closed. No audit entry, login signature or payment occurs.
- `docker inspect`: UID 1000, read-only root, all capabilities dropped,
  `no-new-privileges`, no published port, zero restarts.
- Helios answers the verified `eth_call` in the README with `1.4.1`.
- `down -v` removes all smoke containers and volumes.

An unreachable vault backend makes `vault_status` wait for the 75-second
login timeout. Give the smoke client a timeout longer than that.

## 4. Live Lightning E2E

The `e2e` profile starts `phoenixd-peer`, a second testnet3 wallet with its
own seed and secrets. The runner `mcp/e2e/payments.mjs` starts the real MCP
executable over stdio in the production image. It uses the peer's API
directly as the counterparty.

Preparation (once): see the
[README](../README.md#live-payment-e2e-profile). Both wallets need a channel
and spendable balance.

Steps and pass criteria. `A` is `E2E_AMOUNT_SAT` (default 10).

| # | Step | Pass criteria |
|---|---|---|
| 1 | `tools/list` | All payment tools are present. |
| 2 | `get_incoming_by_hash` for an unknown hash | `unknown` |
| 3 | `decode_invoice`, then `pay_invoice` for a peer invoice | Chain, hash, amount and description match. Payment succeeds without a preimage. `get_outgoing_by_hash` gives `succeeded` and `sentSat = A + fee`. The peer has a paid incoming record for `A`. |
| 4 | `create_invoice`; the peer pays it | Before: `pending` with a future `expiresAt`. After: `paid` with `receivedSat = A`. |
| 5 | `decode_offer`, then `pay_offer` for the peer's offer | No blinded path in the decode. `get_outgoing_by_id` gives `succeeded`, the same hash, and `sentSat = A + feeSat`. The peer has a paid record. |
| 6 | `create_offer` with an amount; `decode_offer`; the peer pays it | Decoded amount is `A × 1000` msat and the description matches. `get_incoming_by_hash` gives `paid`. |
| 7 | `pay_lightning_address` to the peer's `₿user@testnet.phoenixwallet.me` | Payment succeeds. The peer has a paid record for `A`. |
| 8 | `create_invoice` with `descriptionHash` and `externalId`; the peer pays it | `list_incoming` with the external ID shows one unpaid row, then one paid row with `receivedSat = A`, without preimage or invoice. |

The runner prints each payment hash before it pays. For offers and Lightning
addresses the hash is known only after payment, so the runner tells you to
check `list_outgoing`. Any failure gives a nonzero exit status.

## 5. Live on-chain E2E (opt-in)

```bash
E2E_ONCHAIN_SAT=2000 E2E_FEERATE=2 \
  docker compose --profile e2e run --rm -e E2E_ONCHAIN_SAT -e E2E_FEERATE mcp-e2e
```

| # | Step | Pass criteria |
|---|---|---|
| 9 | `pay_on_chain` of `E2E_ONCHAIN_SAT` to the peer's swap-in address at `E2E_FEERATE` | Status `published` with a transaction ID. `list_outgoing` gets a `splice_out` row with that ID. `get_outgoing_by_id` gives `succeeded`, the same ID, and `sentSat ≥` the amount. |
| 10 | `bump_fee` at `E2E_FEERATE + 3` | `published` with a `splice_cpfp` row for the child transaction, or `not_needed` when the transaction is already confirmed. |

Cost: the amount (it goes to the peer's swap-in address) plus two mining
fees. Example on 2026-12-03: 307 sat for the splice-out at 2 sat/vB and
1 014 sat for the CPFP child. You can check the transactions on a testnet3
block explorer. The amount stays at the peer's swap-in address until the
peer's swap-in rules accept it.

## 6. Ethereum CLI

```bash
docker compose --profile vault-test run --rm eth-wallet status
docker compose --profile vault-test run --rm eth-wallet vault 0xD77Ae6d44C6f3808D8253cfCA836efBF12743689
docker compose --profile vault-test run --rm eth-wallet send 0xbad 1   # must exit 1
```

Pass criteria: chain 11155111; the recorded Safe has two owners and
threshold 2; invalid input exits 1 before the key is opened.

## 7. Live vault flow

Needs a reachable lnurl2evm testnet3 deployment (`SATSBRIDGE_INSTANCE=sepolia`)
and Sepolia ETH. Follow the README steps. Not run yet.

## Recovery after a failed live run

1. Do not run the test again at once.
2. For each printed payment hash, call `get_outgoing_by_hash` on the sender.
   For offers and Lightning addresses, read `list_outgoing` with
   `includeUnsuccessful` for the time of the run.
3. For on-chain steps, find `splice_out` and `splice_cpfp` rows in
   `list_outgoing`, and check the transaction IDs on a block explorer.
4. Start a new run only when no payment of the failed run is `pending`.

A known example: on 2026-12-03 the first `pay_lightning_address` call
returned "outcome unknown". `list_outgoing` showed no new payment, and later
calls succeeded. The first address resolution from the phoenixd container
probably failed. phoenixd reports a resolution error as HTTP 500, which the
client cannot tell apart from an error after payment, so it is correctly
"unknown".
