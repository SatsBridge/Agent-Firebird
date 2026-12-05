# Phoenixd MCP

This service exposes 17 Phoenixd tools over MCP, seven LNURL vault tools and
five [strategy tools](../README.md#dca-strategy) that work when a vault is
configured, and `get_policy`. An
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

- `get_funding_info` estimates the minimum deposit: 1 sat when the inbound
  liquidity is at least 100000 sat, else twice the estimated liquidity fees of
  a 100000 sat payment. `create_invoice` adds `warnings` to an invoice above
  the inbound liquidity and below that minimum.
- `create_invoice` takes exactly one of `description` (at most 128
  characters, the phoenixd limit) and `descriptionHash` (for LNURL-pay).
  `create_offer` needs a description when it has an amount. Each call makes a
  new offer; `get_offer` returns the fixed default offer.
- `get_outgoing_by_id` takes the `paymentId` from a payment or from
  `list_outgoing`, and also finds earlier on-chain records. Its `feeSat` is the
  routing fee for Lightning and the mining fee for on-chain records.
  `list_outgoing` rows have `txId` for on-chain records.

Tool hints have three levels. Read tools are read-only. `create_invoice`,
`create_offer`, `prepare_batch`, `prepare_swap` and the vault tools that only sign a login to
the pinned backend are not read-only and not destructive. `pay_invoice`,
`commit`, `deploy_vault` and `strategy_tick` are destructive;
`strategy_report` is read-only. In the policy the tools of the strategy that
change something are `kind: write` with `mode: enforce`, so that a global
`paper` does not swallow a pause; the money of a tick is judged by its `commit`. The server instructions ask the client to get
approval before a destructive call. These are hints (an operator can also make
the server [ask the user](#approval)); the limits are in the
[operator policy](#operator-policy).

## Usage

See the [root README](../README.md#phoenixd-mcp) for startup and MCP client
configuration. Anyone who has the MCP token can spend within the policy limits;
the tick and read tokens open only [their own tools](../README.md#connect-over-http).
Anyone who can start a process in the container can go around the policy. No tool signs a caller-provided LNURL
challenge; only the vault asks Phoenixd for signatures.

## Operator policy

The `mcp` image holds `/usr/local/bin/policygate`. The server runs it once for
each call, and once more for the intent and outcome records. The policy is
`/etc/firebird/policygate.yaml` (in the repository `policygate.yaml`, mounted
read-only). The tool table must name exactly the tools that the server
registers. The file is read on each call, but a single-file mount does not
follow an editor that replaces the file: recreate `mcp` after an edit.

Spend tools are `pay_invoice` and the fee payments of `commit` and `deploy_vault`. `pay_invoice`
costs the amount plus the Lightning fee reserve; `commit` costs the batch fee
plus the reserve, and nothing when the fee is already paid. The wallet daily
budget counts the Phoenixd history of 24 hours, settled holds that are not in
the history yet, and open and unknown holds. It survives restarts. The session
budget is per process and is not a protection: a restart resets it.

### EVM rules

`prepare_batch`, `prepare_swap` and `commit` are judged call by call from the wire calls
`{to, value, data}` that will be signed. The server turns a `transfer` element
into a wire call before the policy sees it. The section `mcp.evm`:

| Key | Meaning |
|---|---|
| `recipients` | Addresses that can receive the native coin and tokens. |
| `contracts` | Targets of raw calls. Used only with `allow_raw_calls`. |
| `allow_raw_calls` | Allows calldata that is not empty and not an ERC-20 `transfer`. |
| `assets` | By `native` or a token address: `max_batch` for one batch and `max_daily`, as decimal strings in base units. An asset that is not listed cannot be moved. |
| `gas_caps` | Seven gas limits of the operation. The server has its own fixed ceilings; the policy can only be stricter. |
| `swaps` | Optional: [swaps](#swaps). |

Every other key is required and an empty list allows nothing. The default lists no
recipient, so every batch is refused until the operator adds one. A new Safe is
deployed by its first batch, which needs a listed recipient, or alone by
[`deploy_vault`](#deployment), which needs none.

| Calls | Rule |
|---|---|
| Empty calldata | `to` in `recipients`. |
| ERC-20 `transfer`, canonical encoding | Recipient in `recipients`, token in `assets`; with a native value also the token in `recipients`. |
| `approve`, `transferFrom` | Always refused, except the two approvals of a [swap](#swaps). |
| Other encodings of these three methods | Always refused. |
| Anything else (raw) | `allow_raw_calls` and `to` in `contracts`. **Only the target and the native value are checked:** such a call can still spend tokens or grant rights (`increaseAllowance`, `permit`, methods of the contract itself). |

A call to the Safe itself is always refused. `prepare_batch` checks every rule
but the gas caps, before the backend is asked, and reserves nothing. `commit`
checks everything again, with the gas of the prepared operation, before it
signs or pays; a repeated `commit` whose fee is paid signs nothing and is not
judged by these rules.

`max_daily` bounds the sum of the operations whose signature was requested in
the last 24 hours. It does not bound what executes in a day: a signed operation
can stay valid longer. These sums are in `/data/policy/evm-holds.json`
(`paper-evm-holds.json` in paper mode), one row for each operation, written
before the signature. A row is removed early only if no signature was
requested. A failed payment or a failed signer keeps it. `policy-holds` does
not list or release these rows.

### Deployment

`deploy_vault {waitMs?}` deploys the Safe and does nothing else, and pays for it
from Phoenixd. In one call the server:

1. Logs in and prepares an operation with one call
   `{to: 0x0000…0000, value: "0", data: "0x"}`.
2. Checks through Helios that the Safe has no code and that the operation
   carries the factory. A deployed Safe is refused here: nothing is signed or
   paid.
3. Asks the policy. The fee, `mcp.tools.deploy_vault.max_fee_sat`, both budgets
   and `gas_caps` apply. `recipients`, `assets` and the balances do not: nothing
   moves. Any other operation is refused with `not_a_deployment`.
4. Lets Phoenixd sign the operation (LNURL-auth) and pay the fee invoice, as
   `commit` does, and waits up to `waitMs` for the receipt.

The answer is that of `commit`; with `committed` it also has `address` and
`deployed` read through Helios (`null` if not readable; Helios can lag about a
minute). An open deployment is used again: after `payment_unknown` or `pending`,
call `deploy_vault` again to reconcile it; no second fee is paid. One that
expired before a payment attempt is prepared again. The fee hold has the tool
`deploy_vault`. The deployment never asks the user and adds nothing to
`max_daily`.

### Swaps

`prepare_swap {tokenIn: "native" | address, tokenOut, amountIn, slippageBps?}`
swaps one vault asset for another in one Uniswap v3 pool on Sepolia: exact
input, one hop, the output goes to the Safe. A native output is not supported.
The router and the quoter are constants of the code.

The server quotes the fee tiers 100, 500, 3000 and 10000 through Helios at one
block and takes the largest output. A tier that reverts has no pool; any other
failure cancels the quote. The floor `amountOutMinimum` is the quote less
`slippageBps` (default 100, or `max_slippage_bps` if it is lower), rounded up.
The deadline is 20 minutes. The answer is that of `prepare_batch` with
`expectedOut`, `minimumOut`, `feeTier`, `deadline` and `quoteBlock`; `commit`
pays as for any batch.

| Input | Wire calls |
|---|---|
| ERC-20 | `approve(router, amountIn)`, the swap, `approve(router, 0)` |
| native | one swap with value `amountIn`, followed inside it by `refundETH()` |

```yaml
mcp:
  evm:
    swaps:                 # no section: swaps are refused
      max_slippage_bps: 100
      pairs:               # one direction each
        - token_in: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"   # USDC, or native
          token_out: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14"  # WETH
          min_rate: {in: "1000000", out: "20000000000000"}  # base units
```

The input asset must be in `assets`, and `amountIn` counts against its limits
and `ask_above`. `recipients`, `contracts` and `allow_raw_calls` play no part:
a call to the router in any other form is refused. The same calls through
`prepare_batch` are judged by the same rules. The default policy has no `swaps`
section.

The quote is read again at `commit`. A price that moved below the floor, or
rose so far that the floor is more than `max_slippage_bps` under the new quote,
refuses the commit: prepare again. At the default slippage equal to the
ceiling, any rise of the price does this.

Limits:

- The quote comes from the same pool and is not a market price. Only `min_rate`
  guards against a bad pool, and it does not move with the market.
- The price can move after the signature. The swap then reverts and the fee is
  spent. Sandwiching is bounded by the floor.
- A pool can leave input unused; the cleanup calls take back the allowance and
  the native coin. `max_daily` counts the whole `amountIn`.
- The `effect` of a verified receipt lists the transfer logs of the Safe, so the
  received `tokenOut` is there.

### Approval

Two optional rules ask the user instead of deciding. Neither is set by default.

| Key | Asks |
|---|---|
| `limits.ask_above_sat` | `pay_invoice` of a larger amount. |
| `evm.assets.<asset>.ask_above` | `commit` of a batch that moves more of the asset, in base units. |

A question comes only after every rule that refuses, so an agreement lifts no
limit. `prepare_batch` and `prepare_swap` never ask. The question is an MCP form elicitation with
one box; it names the action, the recipients, the assets, the amounts in base
units and the fee, and no text of a counterparty. Nothing is held, signed or
paid while it is open. After a yes the call is judged again with the current
state and policy; if the operation changed, the user is asked again. A question
waits 120 s and does not outlive a restart.

The server asks only over the 2026-07-28 protocol revision, which Claude Code
uses, and only a client that declares form elicitation. Any other client gets
`approval_unavailable`. A client without a user, such as `claude -p`, cancels
the question.

**This is a dialog, not a boundary.** The client, or a hook in it, can answer by
itself. The protection is the limits.

The audit log records the ask (`approval: requested`) and the allow after the
yes (`approval: granted`); a refusal is an outcome `approval_declined` or
`approval_unavailable`. In `paper` the ask is recorded, no question is put and
the result says `decision: ask`. In `observe` the ask is recorded and the call
runs.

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
| `max_payment`, `max_fee`, `max_amount` | Over the limit for one payment, batch or deployment fee, or invoice or offer amount. |
| `amount_required` | The policy requires `amountSat`. |
| `session_budget`, `daily_budget` | The cost does not fit the remaining budget. |
| `approval_unavailable` | A rule asks for approval, and the client cannot show the question. |
| `approval_declined` | The user did not agree within 120 s: declined, cancelled, too late or an unknown answer. |
| `chain_mismatch` | The invoice is for another chain than the node. |
| `amount_unknown`, `amount_override` | No known amount, or `amountSat` for an invoice that states one. |
| `duplicate_hash` | The payment hash already has a payment that is not `failed`. |
| `snapshot_missing` | A value that a rule needs could not be read (Phoenixd, Helios or the holds file). |
| `invalid_input` | The arguments cannot be judged. |
| `unknown_tool`, `policy_error` | No rule for the tool, or the policy cannot be used. With `policy_error`, tools of kind `read` still run. |
| `engine_error` | `policygate` gave no usable answer within 2 s. |
| `self_call`, `malformed_call`, `method_forbidden` | A call to the Safe itself, a broken ERC-20 call, or `approve` / `transferFrom`. No setting allows them. |
| `not_a_deployment` | `deploy_vault` holds an operation that does more than deploy the Safe. |
| `raw_disabled`, `contract_not_allowed` | A raw call while they are off, or to a contract that is not listed. |
| `recipient_not_allowed`, `asset_not_allowed` | The recipient or the asset is not listed. |
| `asset_batch_limit`, `asset_daily_budget` | The batch is over `max_batch`, or does not fit what is left of `max_daily`. |
| `gas_cap` | A gas value of the operation is over the policy. |
| `insufficient_balance` | The batch moves more than the Safe holds, by Helios. |
| `swap_disabled`, `swap_pair_not_allowed` | The policy has no `swaps` section, or not this direction. |
| `swap_rate_below_floor` | The floor of the swap is under `min_rate` of the pair. |
| `swap_would_revert`, `swap_floor_too_low` | The floor is over the fresh quote, or more than `max_slippage_bps` under it. |
| `swap_deadline` | The deadline has passed or is more than 20 minutes ahead. |
| `router_call_forbidden` | A call to the swap router that is not the swap form. No setting allows it. |
| `evm_hold_unavailable` | The daily sum of the assets could not be saved, so nothing is signed. |
| `spend_lock` | This process does not hold the spend lock, so it cannot spend: another one has it (for example stdio beside HTTP), the state could not be restored at start, or the lock was lost. |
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

### Spend lock and shutdown

One process holds `spend.lock` and only it spends. It asks the lock holder
before each signature, payment and write of state. This leaves a short window
between the answer and the action: a payment that was sent is settled by
reconciling it, not assumed to have failed.

- The lock is busy at start: the process runs without spending.
- The state cannot be restored at start: spending is off and the lock is freed.
- The lock is lost later: the process signs, pays and writes no more, and exits
  with code 1. Compose restarts it; the new process restores the state.
- `SIGTERM`, `SIGINT`, or the end of stdin: no new calls, then up to 10 s for
  the started ones (120 s for a spend or a DCA tick), then the lock is freed.
  Past the limit the process exits with the work unfinished; the lock goes with
  it, and the payment is to be reconciled.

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
For a batch the log holds the target, value, class, counterparty, amount and the
SHA-256 of the calldata of each call, not the calldata.

A policy without `mcp.evm` cannot be used, so `replay` reports decisions of such
a policy as unverifiable. When you upgrade from such a policy, keep the old log
under another name and let a new one start:

```bash
docker compose stop mcp
docker compose run --rm --no-deps mcp mv /data/policy/audit.jsonl /data/policy/audit-stage1.jsonl
docker compose up -d --build mcp
```

Start a new log the same way when you upgrade to the balance check: a `commit`
recorded without balances is denied when `replay` decides it again.

## Verification

Run in this directory with Node 24:

```bash
npm ci --ignore-scripts
npm test
```

Tests cover MCP initialization, discovery, the policy guard, all 16 wallet tools and all seven vault tools against a local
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

- `vault_status`: log in with Phoenixd and return the validated Safe address,
  with `deployed` and `safeState` from the [chain checks](#chain-checks).
- `get_vault_balance`: read ETH and ERC-20 [balances](#balances) through Helios.
- `prepare_batch`: accept 1–20 calls, within the [EVM rules](#evm-rules). A call
  is a transfer `{op: "transfer", asset, to, amount}`, where `asset` is `native`
  or a token address, or a raw `{to, value, data}`. `amount` and `value` are
  decimal strings in base units (wei). Any batch deploys a new Safe.
- `commit`: sign and pay a verified `accAbstOpK1`, then poll cached receipts.
- `get_receipts`: return UserOperation results without triggering a chain
  rescan, each [compared with Helios](#chain-checks).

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
{"calls":[{"op":"transfer","asset":"native","to":"0xYOUR_RECIPIENT_ADDRESS","amount":"1000000000000000"}]}
```

#### Balances

`get_vault_balance` reads ETH and ERC-20 of the Safe at one latest Helios block
(a reorg is still possible), within 30 s and without a retry. The tokens are
those of the registry, the token keys of `mcp.evm.assets` and up to 10
addresses in the input `tokens`. The result holds `address`, `chainId`,
`block`, `blockTime`, `balanceWei`, `registry` (`ok` or `unreadable`) and
`tokens`; zero balances are shown. An RPC that is not Helios, an old or stopped
head and an unread ETH balance fail the call.

| Token row | Meaning |
|---|---|
| `error: balance_unavailable` | `balanceOf` was not read. There is no `balance`; it is not zero. |
| `error: decimals_mismatch` | The contract disagrees with the registry. No `formatted`. |
| `error: decimals_unavailable` | `decimals()` of a listed token was not read. No `formatted`. |
| `listed: false` | Not in the registry: no symbol, `decimals` from the contract. |

A balance is what the token contract answers. It proves no value.

##### Token registry

`/etc/firebird/tokens.yaml` (`TOKENS_CONFIG`; in the repository `tokens.yaml`,
mounted read-only) gives symbol and decimals. It grants no rights: what may be
spent is `mcp.evm.assets`. No symbol is read from a contract, and no tool
writes the file.

```yaml
version: 1
chain_id: 11155111
tokens:
  - {address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", symbol: USDC, decimals: 6}
```

At most 32 tokens; a quoted address with checksum, not zero, used once; a symbol
of 1 to 12 letters, digits, `.` or `-`, unique without case and not `ETH`;
`decimals` 0 to 77; no other fields. Any error makes the whole registry
unreadable: balances are then unlisted, and Lightning and the policy checks are
not affected. `get_policy` shows the registry as `evm.tokens`, which is
operator data that is not checked against the chain. The file is read on each
call; recreate `mcp` after an edit.

#### Chain checks

The vault reads these facts from Helios (`EVM_RPC_URL`), not from the backend.
The RPC must name itself Helios on Sepolia, and its latest block must be at most
5 minutes old. This checks the configuration; the RPC names itself. All reads of
one check use one block. There is no switch and no unverified fallback: a
stopped or lagging Helios stops `prepare_batch` and `commit`. The Lightning
tools do not depend on it.

- `prepare_batch`, and `commit` before every signature of an unpaid batch: a
  deployed Safe must have the SafeProxy 1.4.1 code, the pinned singleton, the
  two owners of the login, threshold 2, only the 4337 module, no guard and the
  4337 fallback handler. Else `safe_state_mismatch: <field>`. A paid batch is
  not checked again.
- Deployment: the code on chain decides. An operation has factory data exactly
  while the Safe has no code. Else `deployment_mismatch`: retry in about one
  minute when Helios or the backend is behind, or prepare a new batch when the
  Safe was deployed after `prepare_batch`.
- Receipts (`commit`, `get_receipts`): `verified` is `true`, `false` (with
  `mismatch` and `error`, or with `reason` when the chain could not be read),
  `pending` (Helios has no answer yet; normal for about a minute) or
  `out_of_window` (older than 8191 blocks, about 27 hours). `finalized` tells
  whether the block is final. A mismatch is written to the vault audit as
  `receipt_mismatch`. `get_receipts` takes `userOpHash` and `limit` (default and most
  20), returns `receipts`, newest first, and `omitted`, and verifies the
  returned rows within 60 s. `commit` repeats the read of its receipt while it is not confirmed and has
  no mismatch, until `waitMs` of the call that started the run ends. Nothing
  is signed or paid again, and the operation is completed either way. The
  check never changes the `status` of `commit`.
- A verified row may have `effect`, read from the logs of the Helios receipt
  between the previous operation boundary of the EntryPoint and the event of
  this operation: `kind` (`call`, `deploy`, `transfer` or `failed`),
  `deployed`, and `transfers` (`token`, `direction` `in`, `out` or `self`,
  `amount` in base units, `counterparty`). Only transfers to or from the Safe
  are listed. `token` is `native` for ETH, which Sepolia logs from the system
  address `0xff..fe`; gas is not listed. A log is what the emitting token says:
  `verified` confirms the receipt, not the token, and the list is no proof of a
  balance. A `failed` operation lists nothing, yet its fee is spent. Without the
  start of the execution in the logs there is no `effect`.
- `commit.intent` in `audit.jsonl` records the block of the check.
- Balances: the native balance and that of every listed token that a call goes
  to are read at one block and judged by the policy. A batch that moves more
  (the value of every call, the amounts of the `transfer` calls) is denied with
  `insufficient_balance`; a needed balance that cannot be read, a stale or
  stopped Helios included, with `snapshot_missing`, where the mode decides. An
  unpaid `commit` always needs them. `prepare_batch` reads them only after a
  login: no login is signed for a balance. This protects the fee and is a
  heuristic: what the batch brings in does not count, nothing is reserved
  between batches, and gas is not counted (the paymaster pays it).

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
backend reports until Helios confirms them.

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
