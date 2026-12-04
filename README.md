# Agent-Firebird

A local testnet stack for an agent that pays over Lightning and verifies
Ethereum state without trust in an RPC provider.

| Service | What it does | Network | Keys |
|---|---|---|---|
| `phoenixd` | Lightning wallet: phoenixd 0.9.3 built from the [SatsBridge fork](https://github.com/SatsBridge/phoenixd) (see [Phoenixd fork](#phoenixd-fork)). Signs LNURL-auth, pays and receives. | Bitcoin testnet3 | Seed in its volume |
| `helios` | Ethereum light client (a16z Helios 0.12.1). Verifies execution data against the beacon chain and serves it as JSON-RPC. | Sepolia | None |
| `helios-rpc` | Temporary filter between Helios and the execution RPC (see [Known limits](#known-limits-tested-2026-12-03)). Holds the RPC URL. | Sepolia | RPC URL |
| `mcp` | Phoenixd tools and optional LNURL vault tools over MCP stdio. | Lightning and EVM Docker networks | Phoenixd API password |

The wallet and light client are on separate Docker networks, so neither can reach the
other directly. The MCP service joins both networks for vault operations. Both APIs are published on `127.0.0.1` only.

## Requirements

- Docker with Compose v2.
- Network access to the endpoints in `.env.example` and in
  `scripts/init-secrets.sh`.

## Start

```bash
cp .env.example .env
scripts/init-secrets.sh            # makes ./secrets/ (never committed)
docker compose up -d --build       # first phoenixd build: about 15 minutes
docker compose ps                  # phoenixd and helios become healthy, mcp stays running
```

To use your own Sepolia execution RPC (it must support `eth_getProof`), set it
before the first run:

```bash
HELIOS_EXECUTION_RPC=https://your-provider/key scripts/init-secrets.sh
```

## Phoenixd MCP

The MCP service has 20 wallet tools:

| Group | Tools |
|---|---|
| Node | `get_info`, `get_balance`, `estimate_liquidity_fees` |
| Receive | `create_invoice` (description or `descriptionHash`), `create_offer`, `get_offer`, `get_ln_address`, `get_swap_in_address` |
| Inspect | `decode_invoice`, `decode_offer` |
| Pay | `pay_invoice`, `pay_offer`, `pay_lightning_address`, `pay_on_chain` (splice-out), `bump_fee` (CPFP) |
| Status and history | `get_incoming_by_hash`, `get_outgoing_by_hash`, `get_outgoing_by_id`, `list_incoming`, `list_outgoing` |

Payments execute directly. Anyone able to launch an MCP session has authority
to spend the wallet balance. No tool signs a caller-provided LNURL challenge;
only the vault asks Phoenixd for signatures, after its own checks. Tool hints
mark the pay tools, `bump_fee` and `commit` as destructive, and the server
instructions tell the client to get approval before it calls them.
Hints and instructions are advice to the client. They do not enforce limits.
There is no `sendAll`, no invoice webhook and no channel close.

Start the stack, then configure a local MCP client with this stdio command.
Use the absolute repository path for `--project-directory`.

```json
{
  "mcpServers": {
    "firebird": {
      "command": "docker",
      "args": [
        "compose", "--project-directory", "/path/to/Agent-Firebird",
        "exec", "-T", "mcp", "node", "dist/index.js"
      ]
    }
  }
}
```

Each connection starts its own MCP process inside the running container.
The service reads the existing Phoenixd password from a mounted secret and
connects to `http://phoenixd:9740`. The MCP transport uses stdio.

Set `SATSBRIDGE_URL` (and `SATSBRIDGE_INSTANCE`, default `sepolia`) in `.env`
and recreate `mcp` to enable `vault_status`,
`get_vault_balance`, `prepare_batch`, `commit` and `get_receipts` for an external
lnurl2evm testnet deployment. Vault balances use Helios on Sepolia. See the
[LNURL vault guide](mcp/README.md#lnurl-vault-tools) for validation, account
pinning, fee limits and recovery after an unknown result. The
[audit and coverage report](docs/lnurl-audit.md) compares the reference implementation. See
[`mcp/README.md`](mcp/README.md) for usage and testing, and the
[security and verification log](docs/mcp-security-review.md) for review results
and test coverage.

## Check

```bash
# phoenixd: node info. The full-access password is in ./secrets/.
curl -s -u ":$(cat secrets/phoenixd_password)" http://127.0.0.1:9740/getinfo  # gitleaks:allow

# helios: a verified contract read. Safe 1.4.1 singleton VERSION() -> "1.4.1".
curl -s -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_call","params":[{"to":"0x41675C099F32341bf84BFc5382aF534df5C7461a","data":"0xffa1ad74"},"finalized"]}' \
  http://127.0.0.1:8545
```

## Live payment E2E profile

The opt-in `e2e` profile adds `phoenixd-peer`, a separate testnet3 wallet,
and the one-shot `mcp-e2e` runner. The peer has its own credentials and named
volume. Its API is reachable on the test Docker network.

Initialize the peer and print funding addresses for both wallets.

```bash
scripts/init-secrets.sh --e2e
docker compose --profile e2e up -d --wait phoenixd-peer
docker compose --profile e2e run --rm --build mcp-e2e node e2e/payments.mjs --init
```

Fund both printed addresses with Bitcoin testnet3 coins and wait for channels
and spendable balances. Each run moves 10 sats between the wallets several
times and spends about 30 sats in routing fees. Phoenixd also charges for
channel liquidity when funding a fresh wallet.
Run the live test once both wallets are ready.

```bash
docker compose --profile e2e run --rm --build mcp-e2e
# Optional amount for each direction.
E2E_AMOUNT_SAT=100 docker compose --profile e2e run --rm --build mcp-e2e
```

The runner starts the real MCP executable over stdio. In both directions it
pays a BOLT11 invoice and a BOLT12 offer. It also pays the peer's Lightning
address, and has the peer pay a `descriptionHash` invoice that it then finds
with `list_incoming` by external ID. Each payment requires a settled sender
record and a matching paid receiver record with the expected hash and amount.
Missing funding or failed settlement produces a nonzero exit status.

The on-chain tools spend mining fees and leave an unconfirmed transaction, so
they run only when you ask for them:

```bash
E2E_ONCHAIN_SAT=2000 E2E_FEERATE=2 \
  docker compose --profile e2e run --rm -e E2E_ONCHAIN_SAT -e E2E_FEERATE mcp-e2e
```

This sends the amount to the peer's swap-in address with `pay_on_chain`,
finds its `splice_out` record, then calls `bump_fee`. The
[testing specification](docs/testing.md) lists each step, its pass criteria
and its cost.

Invoice payment hashes are printed before sending. Offer and Lightning address
hashes are known only after payment. If a run is interrupted or reports an
unknown outcome, reconcile those hashes, or `list_outgoing` for the time of
the run, on the sender before starting a new run. A new run creates new
invoices.

Stop the peer with `docker compose --profile e2e stop phoenixd-peer`. Its
volume preserves the seed, channels and funding for the next test run.
Default Compose startup leaves the E2E services disabled. CI checks the profile
configuration and receipt assertions. Live payment tests require funded wallets.

## Ethereum vault test profile

The opt-in `vault-test` profile adds `eth-wallet`, a one-shot Sepolia CLI using
Helios. It reuses the MCP image and viem dependency, opens no port, joins only
the EVM network, and mounts its own private-key secret. Default startup leaves
it disabled. It has no access to the Phoenixd password or seed.

```bash
scripts/init-secrets.sh --eth-wallet
docker compose --profile vault-test run --rm --build eth-wallet status
```

Fund the printed address with Sepolia ETH. The key stays in
`secrets/eth_wallet_key`; keep it to reuse this account. Never use a mainnet key.
The CLI refuses RPCs that report a chain other than Sepolia. It supports four
commands; amounts are integer wei, not ETH decimals:

```bash
# Address and finalized ETH balance of the test wallet.
docker compose --profile vault-test run --rm eth-wallet status

# Finalized vault code, ETH balance, owners and threshold.
docker compose --profile vault-test run --rm eth-wallet vault SAFE_ADDRESS

# Fund the vault with 0.001 ETH plus the sender's gas cost.
docker compose --profile vault-test run --rm eth-wallet send SAFE_ADDRESS 1000000000000000

# Verify successful inclusion and whether the receipt is finalized.
docker compose --profile vault-test run --rm eth-wallet receipt TRANSACTION_HASH
```

To test the MCP vault flow, set `SATSBRIDGE_URL` and run
`docker compose up -d --build mcp`. Keep one MCP session open for these steps:

1. Call `vault_status` and inspect that address with the CLI `vault` command.
   If undeployed, prepare a zero-value, empty-data CALL to the zero address,
   then call `commit` with its identifier. This spends testnet Lightning fees.
2. Fund the returned Safe with CLI `send`, then check its receipt. Wait until
   `finalized` is true before comparing the CLI balance with `get_vault_balance`.
   A deployed vault should report two owners and threshold `2`.
3. Prepare a CALL back to the CLI wallet's address with `value` set to
   `1000000000000000` and `data` to `0x`. Inspect the plan, commit it, and verify
   the returned transaction hash with CLI `receipt`. After finality, CLI
   `status` should show the returned ETH and the vault should show the debit.

Send one transaction at a time and wait for finality before the next send;
Helios's verified nonce can lag the pending pool. The CLI prints the signed
transaction hash before broadcasting. If the response is lost, check that hash
before sending again. It does not automatically retry broadcasts. A receipt
lookup can fail while Helios catches up; retry the read. The wallet requires
external Sepolia funding and the vault requires funded Phoenixd testnet3
channels plus a reachable lnurl2evm deployment.

The [audit log](docs/lnurl-audit.md#ethereum-client-verification) records local
unit coverage and live read-only checks. Tests sign transactions against a
local RPC fixture; they do not spend testnet funds in CI.

## Phoenixd fork

The `phoenixd` service is built from branch `firebird` of
[SatsBridge/phoenixd](https://github.com/SatsBridge/phoenixd), a fork of
[ACINQ/phoenixd](https://github.com/ACINQ/phoenixd) (Apache-2.0). The fork is
for LNURL features and small Firebird changes. At this time it is upstream
`v0.9.3` plus a notes file (`FIREBIRD.md`), with no code changes.

- `phoenixd/Dockerfile` follows the upstream Dockerfile. It builds one commit,
  set in `PHOENIXD_COMMIT`. To use a new fork commit, change that value and
  run `docker compose build phoenixd`.
- The image has the same user (uid 1000), paths and entrypoint as
  `acinq/phoenixd:0.9.3`. A data volume made by the stock image works.
- `getinfo` shows `0.9.3-<commit>`. The commit is the fork commit.
- The e2e counterparty (`phoenixd-peer`) stays on the stock image.
- Rules for fork changes are in `FIREBIRD.md` in the fork.

## Security notes

- **Secrets** are files in `./secrets/` (directory `0700`), mounted as compose
  secrets. They never show in process arguments, `docker inspect` or
  `phoenix.conf`. The files are `0644` because the two containers read them
  as different users.
- **Containers** have a read-only root filesystem, no Linux capabilities and
  `no-new-privileges`. Images are pinned by digest, and the Helios binary is
  checked against its release SHA-256. The phoenixd build fetches one pinned
  fork commit and checks its hash; Gradle checks its own distribution
  SHA-256.
- **Helios trust root** is the checkpoint. On testnet the stack takes it from
  `HELIOS_FALLBACK` (a checkpoint sync API). For any other use, set
  `HELIOS_CHECKPOINT` to a finalized block root that you checked yourself.
  `--load-external-fallback` is never used.
- **Payments to counterparties' servers.** `pay_lightning_address` makes
  phoenixd resolve the domain (BIP-353 DNS or LNURL-pay over HTTPS). The
  request comes from the wallet container. `pay_on_chain` and `bump_fee`
  refuse fee rates above 500 sat/vbyte; phoenixd refuses addresses of other
  chains.
- **Back up the phoenixd volume** (`agent-firebird_phoenixd_testnet_data`). It
  holds `seed.dat`. One seed must never run in two phoenixd instances at the
  same time: this force-closes channels.

## Known limits (tested 2026-12-03)

- **A vault login signature can serve as a Safe owner signature** (found
  2026-12-04). The vault backend chooses the login challenge, Phoenixd uses the
  same key for logins and vault operations, and the signature covers 32 bytes
  without their meaning. The backend holds the other key of the 2-of-2 Safe.
  A hostile or compromised backend can get such a signature through any vault
  tool, also one that only reads, because each of them can log in. The checks
  in this repository do not stop this. Only a change of the backend can fix
  it. Do not keep significant value in the vault.
- The backend sets no expiry on a vault operation (`validUntil` 0). A signed
  operation can still execute after a failed or unknown fee payment, or after
  the batch expired. If you prepare the same transfer again, it can execute
  twice.
- Sepolia runs the Gloas fork. The latest head that Helios can verify is about
  50 s old. Use the `finalized` block tag for checks that must not fail.
- Some public endpoints do not work with Helios. The defaults are the ones
  that passed the test: Tenderly for execution, Nimbus for consensus.
  `ethereum-sepolia-rpc.publicnode.com` gave inconsistent heads and refused
  proofs older than its window. `lodestar-sepolia.chainsafe.io` left the
  Helios head stuck.
- Tenderly adds `blobGasUsed: "0x0"` to receipts of non-blob transactions.
  Helios 0.12.1 then fails `eth_getTransactionReceipt`, `eth_getBlockReceipts`
  and `eth_getLogs` with `invalid receipt metadata`. The `helios-rpc` service
  removes that value only; Helios still verifies the receipts. Remove it when
  Helios accepts the value or the provider stops sending it.
- Tenderly without a key limits parallel requests (HTTP 429; Helios retries, so
  a burst of calls gets slower) and has a daily traffic quota. You can switch
  to `https://rpc.sepolia.ethpandaops.io`, which does not send the extra
  `blobGasUsed`. Write the URL to the secret and recreate the filter:

  ```bash
  printf '%s\n' https://rpc.sepolia.ethpandaops.io > secrets/helios_execution_rpc
  docker compose up -d --force-recreate helios-rpc
  ```

  This replaces the current URL: keep a copy if it has your API key. The
  default `HELIOS_FALLBACK` is from the same operator, so set
  `HELIOS_CHECKPOINT` too. ethpandaops was tested for a few minutes only, with
  two `eth_call` timeouts in one run.
- Helios serves receipts and blocks of the last 8191 blocks (about 27 hours)
  only.

## Testing

See the [testing specification](docs/testing.md): unit and MCP tests, CI,
Compose smoke, live Lightning and on-chain E2E, the Ethereum CLI and the
vault flow, with pass criteria and recovery steps.

## Continuous integration

`.github/workflows/lint.yml` runs one job of about one minute: gitleaks,
yamllint, actionlint, ShellCheck, hadolint and `docker compose config`. It
uses only pinned release binaries and `actions/checkout`. It needs no paid
service and no token. The same job builds the MCP code in its pinned Node
image and runs its tests with coverage.

## Acknowledgments

The feature set of the Phoenixd tools follows
[phoenixd-mcp-server](https://github.com/Sharmaz/phoenixd-mcp-server) by Ivan
Robles (Sharmaz), MIT license. Firebird took from it the tool list for BOLT12
offers, Lightning addresses, on-chain sends, fee bumps, incoming history,
description hashes and lookup by payment ID. The code is a separate
implementation with input checks, outcome handling and redaction. Firebird
does not copy its source code.

The `phoenixd` service is built from
[SatsBridge/phoenixd](https://github.com/SatsBridge/phoenixd), a fork of
[phoenixd](https://github.com/ACINQ/phoenixd) by ACINQ, Apache-2.0 license.
The fork keeps the upstream code and license. Firebird changes are separate
commits on the `firebird` branch. `phoenixd/Dockerfile` follows the upstream
`.docker/Dockerfile`.

The `helios` service runs [Helios](https://github.com/a16z/helios) by a16z,
MIT license. The image uses the official release binary without changes and
checks it against its published SHA-256.
