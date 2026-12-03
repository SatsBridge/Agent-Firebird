# Agent-Firebird

A local testnet stack for an agent that pays over Lightning and verifies
Ethereum state without trust in an RPC provider.

| Service | What it does | Network | Keys |
|---|---|---|---|
| `phoenixd` | Lightning wallet (ACINQ phoenixd 0.9.3). Signs LNURL-auth, pays and receives. | Bitcoin testnet3 | Seed in its volume |
| `helios` | Ethereum light client (a16z Helios 0.12.1). Verifies execution data against the beacon chain and serves it as JSON-RPC. | Sepolia | None |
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
docker compose up -d --build
docker compose ps                  # phoenixd and helios become healthy, mcp stays running
```

To use your own Sepolia execution RPC (it must support `eth_getProof`), set it
before the first run:

```bash
HELIOS_EXECUTION_RPC=https://your-provider/key scripts/init-secrets.sh
```

## Phoenixd MCP

The MCP service provides node information, balance, receiving invoices and
addresses, fee estimates, invoice decoding, invoice payments, payment status
by hash in both directions, outgoing payment history and LNURL-auth. Payments
and signing execute directly. Anyone able to launch an MCP session has
authority to spend the wallet balance and sign challenges. Tool hints mark
`pay_invoice`, `lnurl_auth` and `commit` as destructive, and the server
instructions tell the client to get approval before it calls them. Hints and
instructions are advice to the client. They do not enforce limits.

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
and spendable balances. Each run pays 10 sats in each direction plus routing
fees. Phoenixd also charges for channel liquidity when funding a fresh wallet.
Run the live test once both wallets are ready.

```bash
docker compose --profile e2e run --rm --build mcp-e2e
# Optional amount for each direction.
E2E_AMOUNT_SAT=100 docker compose --profile e2e run --rm --build mcp-e2e
```

The runner starts the real MCP executable over stdio, pays a peer invoice
through `pay_invoice`, then creates an invoice through `create_invoice` and
pays it from the peer. Both directions require a settled outgoing record and
a matching paid incoming record with the expected hash and amount. The runner
also checks `decode_invoice` before it pays, and `get_incoming_by_hash` for an
unknown hash, an unpaid invoice and the paid invoice.
Missing funding or failed settlement produces a nonzero exit status.

Payment hashes are printed before sending. If a run is interrupted or reports
an unknown outcome, reconcile those hashes on the sender before starting a new
run. A new run creates new invoices.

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

## Security notes

- **Secrets** are files in `./secrets/` (directory `0700`), mounted as compose
  secrets. They never show in process arguments, `docker inspect` or
  `phoenix.conf`. The files are `0644` because the two containers read them
  as different users.
- **Containers** have a read-only root filesystem, no Linux capabilities and
  `no-new-privileges`. Images are pinned by digest, and the Helios binary is
  checked against its release SHA-256.
- **Helios trust root** is the checkpoint. On testnet the stack takes it from
  `HELIOS_FALLBACK` (a checkpoint sync API). For any other use, set
  `HELIOS_CHECKPOINT` to a finalized block root that you checked yourself.
  `--load-external-fallback` is never used.
- **Back up the phoenixd volume** (`agent-firebird_phoenixd_testnet_data`). It
  holds `seed.dat`. One seed must never run in two phoenixd instances at the
  same time: this force-closes channels.

## Known limits (tested 2026-12-03)

- Sepolia runs the Gloas fork. The latest head that Helios can verify is about
  50 s old. Use the `finalized` block tag for checks that must not fail.
- Some public endpoints do not work with Helios. The defaults are the ones
  that passed the test: Tenderly for execution, Nimbus for consensus.
  `ethereum-sepolia-rpc.publicnode.com` gave inconsistent heads and refused
  proofs older than its window. `lodestar-sepolia.chainsafe.io` left the
  Helios head stuck.

## Continuous integration

`.github/workflows/lint.yml` runs one job of about one minute: gitleaks,
yamllint, actionlint, ShellCheck, hadolint and `docker compose config`. It
uses only pinned release binaries and `actions/checkout`. It needs no paid
service and no token. The same job builds the MCP code in its pinned Node
image and runs its tests with coverage.
