# Phoenixd MCP

This service exposes 20 Phoenixd tools over MCP stdio, plus five
optional LNURL vault tools. It uses the
wallet already defined in the root Compose file. The intended deployment is
one trusted local operator on the existing Bitcoin testnet3 stack.

The client validates responses, uses HTTP Basic authentication, enforces
request deadlines and rejects redirects. Payment responses distinguish success,
failure and unknown outcomes. Callers must reconcile unknown outcomes before
retrying: `get_outgoing_by_hash` for an invoice; `list_outgoing` with
`includeUnsuccessful` for an offer or a Lightning address, because phoenixd
finds the hash only during payment; a new `splice_out` or `splice_cpfp` row in
`list_outgoing` for `pay_on_chain` and `bump_fee`. `get_incoming_by_hash` tells if an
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
- `pay_offer` takes `amountSat` when the offer has no amount.
  `pay_lightning_address` always takes `amountSat`. Both accept a payer
  `message` of at most 128 characters.
- `pay_on_chain` is a splice-out from the channel to a testnet3 address.
  `bump_fee` raises the fee rate of unconfirmed channel transactions with
  CPFP, or returns `not_needed`. Both take an integer fee rate of 1–500
  sat/vbyte, pay the mining fee from the wallet, and return the transaction
  ID. When phoenixd refuses (for example "no channel available" or "Invalid
  address"), the error says that nothing was published.
- `get_outgoing_by_id` takes the `paymentId` from a payment or from
  `list_outgoing`, and also finds on-chain records. Its `feeSat` is the
  routing fee for Lightning and the mining fee for on-chain records.
  `list_outgoing` rows have `txId` for on-chain records.

Tool hints have three levels. Read tools are read-only. `create_invoice`,
`create_offer`, `prepare_batch` and the vault tools that only sign a login to
the pinned backend are not read-only and not destructive. `pay_invoice`,
`pay_offer`, `pay_lightning_address`, `pay_on_chain`, `bump_fee` and
`commit` are destructive. The server instructions ask the client to get
approval before a destructive call. These are hints, not limits.

## Usage

See the [root README](../README.md#phoenixd-mcp) for startup and MCP client
configuration. Payments spend wallet funds directly. Anyone able to launch an
MCP session has that authority. No tool signs a caller-provided LNURL
challenge; only the vault asks Phoenixd for signatures.

## Verification

Run in this directory with Node 24:

```bash
npm ci --ignore-scripts
npm test
```

Tests cover MCP initialization, discovery and all 20 wallet tools and all five optional vault tools against a local
Phoenixd HTTP test double, including input validation, payment outcomes,
authentication, redirect rejection and sensitive output removal. The root CI
job runs the same build and tests inside the pinned Node image.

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
MCP process. Keep the same stdio session between prepare and commit. After a
restart or lost connection, inspect the audit, `get_outgoing_by_hash` and
`get_receipts` before preparing a replacement; the old operation may already
have executed. Raw EVM CALLs can spend the vault's
assets; there are no asset allowlists, daily budgets or swap price policies.

The [Ethereum vault test profile](../README.md#ethereum-vault-test-profile)
provides a separate Sepolia account for funding the vault and checking native
transfers and Safe owners through Helios. It runs `dist/eth-wallet.js` from the
same image and needs no additional package or local chain.
