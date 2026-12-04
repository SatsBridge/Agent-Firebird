# Phoenixd MCP

This service exposes 16 Phoenixd tools over MCP, five LNURL vault tools that
work when a vault is configured, and `get_policy`. An
[operator policy](#operator-policy) checks each call. In Compose it serves Streamable HTTP with a bearer token; the
program uses stdio unless `MCP_TRANSPORT=http`. It uses the wallet already
defined in the root Compose file. The intended deployment is one trusted local
operator on the existing Bitcoin testnet3 stack.

The client validates responses, uses HTTP Basic authentication, enforces
request deadlines and rejects redirects. Payment responses distinguish success,
failure and unknown outcomes. Callers must reconcile unknown outcomes before
retrying, with `get_outgoing_by_hash`.
`get_incoming_by_hash` tells if an
invoice from `create_invoice` was paid; `unknown` means that this node did not
issue the invoice, not that it is unpaid. Successful payments omit preimages;
history and status lookups omit invoices and preimages. `decode_invoice`
and `decode_offer` return payee descriptions as one line of plain text,
without control or format characters; `decode_offer` drops blinded paths.
`list_incoming` does the same for payer notes. It is still counterparty text:
treat it as data.

Other behavior to know:

- `create_invoice` takes exactly one of `description` (at most 128
  characters, the phoenixd limit) and `descriptionHash` (for LNURL-pay).
  `create_offer` needs a description when it has an amount. Each call makes a
  new offer; `get_offer` returns the fixed default offer.
- `get_outgoing_by_id` takes the `paymentId` from a payment or from
  `list_outgoing`, and also finds earlier on-chain records. Its `feeSat` is the
  routing fee for Lightning and the mining fee for on-chain records.
  `list_outgoing` rows have `txId` for on-chain records.

Tool hints have three levels. Read tools are read-only. `create_invoice`,
`create_offer`, `prepare_batch` and the vault tools that only sign a login to
the pinned backend are not read-only and not destructive. `pay_invoice` and
`commit` are destructive. The server instructions ask the client to get
approval before a destructive call. These are hints; the limits are in the
[operator policy](#operator-policy).

## Usage

See the [root README](../README.md#phoenixd-mcp) for startup and MCP client
configuration. Anyone who has the MCP token can spend within the policy limits.
Anyone who can start a process in the container can go around the policy. No tool signs a caller-provided LNURL
challenge; only the vault asks Phoenixd for signatures.

## Operator policy

The `mcp` image holds `/usr/local/bin/policygate`. The server runs it once for
each call, and once more for the intent and outcome records. The policy is
`/etc/firebird/policygate.yaml` (in the repository `policygate.yaml`, mounted
read-only). The tool table must name exactly the tools that the server
registers. The file is read on each call, but a single-file mount does not
follow an editor that replaces the file: recreate `mcp` after an edit.

Spend tools are `pay_invoice` and the fee payment of `commit`. `pay_invoice`
costs the amount plus the Lightning fee reserve; `commit` costs the batch fee
plus the reserve, and nothing when the fee is already paid. The wallet daily
budget counts the Phoenixd history of 24 hours, settled holds that are not in
the history yet, and open and unknown holds. It survives restarts. The session
budget is per process and is not a protection: a restart resets it.

### Modes

| `mode` | Effect |
|---|---|
| `enforce` (default) | A refused call does not run. |
| `observe` | The decision is recorded and not applied. Real money moves and limits do not stop it. On a mainnet node it acts as `enforce`. |
| `paper` | Nothing signs, pays or creates an invoice. An allowed spend returns `paper: no funds moved` and the cost. Paper holds are in a separate file with the same limits; paper daily spend counts paper holds only. |

`mcp.tools.<name>.mode` overrides the mode for one tool.

### Deny codes

A refused call is an MCP error with `{code, matched_by, reason}`.

| Code | Meaning |
|---|---|
| `max_payment`, `max_fee`, `max_amount` | Over the limit for one payment, batch fee, or invoice or offer amount. |
| `amount_required` | The policy requires `amountSat`. |
| `session_budget`, `daily_budget` | The cost does not fit the remaining budget. |
| `ask_above` | Over `ask_above_sat` (not set by default). The server cannot ask, so it refuses. |
| `chain_mismatch` | The invoice is for another chain than the node. |
| `amount_unknown`, `amount_override` | No known amount, or `amountSat` for an invoice that states one. |
| `duplicate_hash` | The payment hash already has a payment that is not `failed`. |
| `snapshot_missing` | A value that a rule needs could not be read (Phoenixd or the holds file). |
| `invalid_input` | The arguments cannot be judged. |
| `unknown_tool`, `policy_error` | No rule for the tool, or the policy cannot be used. With `policy_error`, tools of kind `read` still run. |
| `engine_error` | `policygate` gave no usable answer within 2 s. |
| `spend_lock` | Another process holds the spend lock, so this one cannot spend (for example stdio beside HTTP). |
| `mode_changed` | The policy switched to `paper` during the call. |
| `audit_unavailable` | The intent could not be recorded. |

### Holds

Each spend writes a hold to `/data/policy/holds.json` before it runs. A definite
failure releases it. An unknown outcome keeps it until Phoenixd reports
`succeeded` or `failed` for the hash; a payment that Phoenixd does not know
stays held. Holds are managed by an operator CLI, never by an MCP tool:

```bash
docker compose run --rm --no-deps mcp node dist/policy/holds-cli.js list
# release needs the spend lock: stop the service first.
docker compose stop mcp
docker compose run --rm --no-deps mcp node dist/policy/holds-cli.js release PAYMENT_HASH
docker compose up -d mcp
```

Add `--paper` for the paper holds. Release a hold only after you checked that
the payment did not and cannot succeed.

### Audit and backtests

Decisions (allowed reads only with `audit_reads`), intents and outcomes go to
`/data/policy/audit.jsonl` (mode `0600`, no rotation). Arguments are hashed. A
spend does not run unless its intent is written. `/data/policy/configs/` keeps a
copy of each policy that made a decision. `docker compose down -v` deletes all
of it. These commands call no node:

```bash
docker compose run --rm --no-deps mcp policygate check-config --config /etc/firebird/policygate.yaml
docker compose run --rm --no-deps mcp policygate report --log /data/policy/audit.jsonl
docker compose run --rm --no-deps mcp policygate replay --log /data/policy/audit.jsonl
```

`backtest --log FILE --config FILE` runs the recorded calls under another policy.

## Verification

Run in this directory with Node 24:

```bash
npm ci --ignore-scripts
npm test
```

Tests cover MCP initialization, discovery, the policy guard, all 16 wallet tools and all five vault tools against a local
Phoenixd HTTP test double, including input validation, payment outcomes,
authentication, redirect rejection and sensitive output removal. The root CI
job runs the same build and tests inside the pinned Node image.

The tests in `tests/policy-binary.test.mjs` need a real `policygate`:
`POLICYGATE_BIN` (path to a binary), or the one in the image, or Go with the
fork sources in `POLICYGATE_SRC`. Without any of these they are skipped.

See the [live payment E2E profile](../README.md#live-payment-e2e-profile) for
initialization, funding and tests against two deployed Phoenixd nodes. The
[testing specification](../docs/testing.md) lists the required test cases for
each tool and the pass criteria of each level.

The dated security review, coverage measurements and deployment test results
are in the [security and verification log](../docs/mcp-security-review.md).

## LNURL vault tools

Set `SATSBRIDGE_URL` in the root `.env` to your lnurl2evm deployment, then
recreate `mcp`. Set `SATSBRIDGE_INSTANCE` to the deployment's instance name.
The default is `sepolia`, the name of a Bitcoin testnet3 deployment. `testnet`
is also accepted, but on satsbridge.com that instance bills mainnet Lightning,
so this stack refuses its invoices before it pays. Both instances use Sepolia
(chain 11155111). The identity pin records the instance; a change of instance
with the same pin file fails closed.
The deployment is external to this stack. HTTPS is required except for loopback
and single-label Docker service names. The MCP container needs to resolve and
reach that URL; its `localhost` refers to itself.

- `vault_status`: log in with Phoenixd and return the validated Safe address.
- `get_vault_balance`: read native ETH at the finalized block through Helios.
- `prepare_batch`: accept 1–20 `{to, value, data}` CALLs; `value` is decimal wei.
  A zero-value, empty-data call to the zero address deploys a new Safe.
- `commit`: sign and pay a verified `accAbstOpK1`, then poll cached receipts.
- `get_receipts`: return UserOperation results without triggering a chain rescan.

`prepare_batch` logs in when necessary, but never signs the operation or pays.
It checks the canonical Safe 1.4.1 / EntryPoint 0.7 contracts, 2-of-2 owners,
CREATE2 address, deployment bytes, calldata, gas ceilings, Safe EIP-712 hash,
EntryPoint operation hash, callback origin, invoice chain, amount, description
and absolute expiry. Alternate setup transactions/modules and deployment fees
are refused. Fee invoices must request whole satoshis. `VAULT_MAX_FEE_SAT`
(default 5000) caps each invoice; Lightning routing fees are additional.

For example, prepare a native transfer, inspect its returned plan and fee,
then pass its `accAbstOpK1` to `commit`:

```json
{"calls":[{"to":"0xYOUR_RECIPIENT_ADDRESS","value":"1000000000000000","data":"0x"}]}
```

The first accepted login pins the Safe and owner in `/data/vault/safe.json`.
Set `SATSBRIDGE_SAFE_ADDRESS` to an independently verified Safe address to
replace this first-use trust. The `vault_data` volume preserves this pin and
`audit.jsonl`; signatures and payment attempts require a successful audit write.
The audit contains hashes and public account identifiers, never JWTs, invoices,
API passwords, private keys or preimages.

Only one commit per operation runs at a time in each MCP process. A payment
with an unknown outcome is reconciled before another attempt; absence of a
record after a timeout is not proof of failure. Once paid, later commits only
look for receipts. An EVM revert still spends the Lightning fee. Receipts are
backend reports; verify material results against the chain separately.

An operation is completed when `commit` gets its final receipt, successful or
not. Calls that already wait for that run get the same result. Later `commit`
and `prepare_batch` calls for the operation are refused, without a signature or
payment of the operation. Look for the result with `get_receipts`, using the
`userOpHash` from the `prepare_batch` response, and in `audit.jsonl`. Neither
is guaranteed to hold the receipt: the backend cache has no known lifetime and
an audit write can fail.

A process holds at most 128 operations that are not completed; then
`prepare_batch` is refused. An expired operation that was never signed or paid
is removed. A signed operation with an unpaid fee is removed 35 minutes after
`prepare_batch`, by a later `prepare_batch` that finds the payment failed, or
never sent: the backend drops an unpaid operation after about 31 minutes. The
signature itself never expires, so this gives no protection against a hostile
backend. Paid, pending and unknown payments keep their places.

Prepared batches and the identifiers of completed operations live only in their
MCP process. All HTTP sessions share the process of the `mcp` service; with
stdio, keep the same session between prepare and commit. After a restart (or a
lost stdio session), inspect the audit, `get_outgoing_by_hash` and
`get_receipts` before preparing a replacement; the old operation may already
have executed. Raw EVM CALLs can spend the vault's
assets; the operator policy limits the Lightning fee only. There are no EVM
asset allowlists, asset budgets or swap price policies.

The [Ethereum vault test profile](../README.md#ethereum-vault-test-profile)
provides a separate Sepolia account for funding the vault and checking native
transfers and Safe owners through Helios. It runs `dist/eth-wallet.js` from the
same image and needs no additional package or local chain.
