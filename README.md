# Agent-Firebird

A local testnet stack for an agent that pays over Lightning and verifies
Ethereum state without trust in an RPC provider.

| Service | What it does | Network | Keys |
|---|---|---|---|
| `phoenixd` | Lightning wallet: phoenixd 0.9.3 built from the [SatsBridge fork](https://github.com/SatsBridge/phoenixd) (see [Phoenixd fork](#phoenixd-fork)). Signs LNURL-auth, pays and receives. | Bitcoin testnet3 | Seed in its volume |
| `helios` | Ethereum light client (a16z Helios 0.12.1). Verifies execution data against the beacon chain and serves it as JSON-RPC. | Sepolia | None |
| `helios-rpc` | Temporary filter between Helios and the execution RPC (see [Known limits](#known-limits-tested-2026-12-03)). Holds the RPC URL. | Sepolia | RPC URL |
| `mcp` | Phoenixd tools and optional LNURL vault tools over MCP: HTTP in Compose, stdio on request. An [operator policy](#operator-policy) checks each call. | Lightning and EVM Docker networks | Phoenixd API password, MCP token |

The wallet and light client are on separate Docker networks, so neither can reach the
other directly. The MCP service joins both networks for vault operations. All APIs are published on `127.0.0.1` only.

## Requirements

- Docker with Compose v2.
- Network access to the endpoints in `.env.example` and in
  `scripts/init-secrets.sh`.

## Start

```bash
cp .env.example .env
scripts/init-secrets.sh            # makes ./secrets/ (never committed)
docker compose up -d --build       # first phoenixd build: about 15 minutes
docker compose ps                  # phoenixd, helios and mcp become healthy
```

`scripts/setup-mcp.sh` does this for the `mcp` service and its dependencies: it
makes `.env` and missing secrets, builds and starts. It works from any
directory. In an existing checkout run `scripts/init-secrets.sh` again before
`docker compose up`: it adds the missing token files and keeps the other
secrets.

To use your own Sepolia execution RPC (it must support `eth_getProof`), set it
before the first run:

```bash
HELIOS_EXECUTION_RPC=https://your-provider/key scripts/init-secrets.sh
```

## Phoenixd MCP

The MCP service has 30 tools: 17 wallet tools, seven vault tools, five
[strategy tools](#dca-strategy) and `get_policy`.

| Group | Tools |
|---|---|
| Node | `get_info`, `get_balance`, `get_funding_info`, `estimate_liquidity_fees` |
| Policy | `get_policy` |
| Receive | `create_invoice` (description or `descriptionHash`), `create_offer`, `get_offer`, `get_ln_address`, `get_swap_in_address` |
| Inspect | `decode_invoice`, `decode_offer` |
| Pay | `pay_invoice` |
| Status and history | `get_incoming_by_hash`, `get_outgoing_by_hash`, `get_outgoing_by_id`, `list_incoming`, `list_outgoing` |
| Vault | `vault_status`, `get_vault_balance`, `prepare_batch`, `prepare_swap`, `commit`, `deploy_vault`, `get_receipts` |
| Strategy | `strategy_tick`, `strategy_report`, `strategy_set`, `strategy_pause`, `strategy_resume` |

An [operator policy](#operator-policy) checks each call and limits each spend.
Anyone who has the MCP token has authority to spend within those limits.
Anyone who can start a process in the container, or can read `secrets/`, can go
around the policy and spend the whole balance. No tool
signs a caller-provided LNURL challenge; only the vault asks Phoenixd for
signatures, after its own checks. Tool hints mark `pay_invoice` and `commit` as
destructive, and the server instructions tell the client to get approval before
it calls them. Hints and instructions are advice to the client. The limits are
in the operator policy. There is no `sendAll`, no invoice webhook and no channel close.

### Operator policy

`policygate`, built into the `mcp` image from the
[SatsBridge fork of PolicyApprovalGate](https://github.com/SatsBridge/PolicyApprovalGate),
judges each tool call before it runs. The policy is
[`mcp/policygate.yaml`](mcp/policygate.yaml), mounted read-only. Its limits are
small testnet values, not reviewed for real funds:

| Limit | Default |
|---|---|
| One payment (`pay_invoice`) | 100 sat |
| One MCP process, until restart | 1000 sat |
| Wallet, 24 hours | 1000 sat |
| Lightning fee reserve, added to each spend | 5 sat + 1 % |
| Vault batch fee (`commit`) | 100 sat |
| `create_invoice`, `create_offer` amount | 5000 sat |
| Vault native ETH, one batch / 24 hours of signatures | 0.001 / 0.003 ETH |
| Vault recipients, contracts, raw calls | none, none, off |

With the empty recipient list every vault batch is refused. Add your addresses
under `mcp.evm.recipients`; see the
[EVM rules](mcp/README.md#evm-rules).

`get_vault_balance` reads ETH and the tokens of the operator registry,
[`mcp/tokens.yaml`](mcp/tokens.yaml); see
[token registry](mcp/README.md#token-registry).

`get_policy` shows the mode, the limits and the remaining budget. A refused call
returns a code, the matched rule and a reason. After you edit the policy, run
`docker compose up -d --force-recreate mcp`. Modes, deny codes, holds and the
audit log are described in the
[MCP guide](mcp/README.md#operator-policy).

### Connect over HTTP

The `mcp` service serves Streamable HTTP on `http://127.0.0.1:8790/mcp`
(`MCP_LISTEN_PORT` changes the host port). Each request needs the bearer token
from `secrets/mcp_auth_token`. Start the stack, then connect Claude Code:

```bash
/path/to/Agent-Firebird/scripts/connect-mcp.sh
```

The script reads the token of its own checkout, checks that the endpoint
accepts it and registers `firebird` in user scope. It replaces `firebird`
entries in user scope and in the local scope of the current directory. For
another client, give it the URL and the header `Authorization: Bearer <token>`.

The client keeps a copy of the token in its configuration, and the command
line of `claude mcp add` shows it to local users while it runs. To make a new token,
delete `secrets/mcp_auth_token`, run `scripts/init-secrets.sh`, recreate `mcp`
(`docker compose up -d --force-recreate mcp`) and run `scripts/connect-mcp.sh`.

Each token file opens its own set of tools. A tool outside the set is neither
listed nor callable, and a session answers only the token that opened it. The
operator policy is the same for all of them.

| Token | Tools |
|---|---|
| `secrets/mcp_auth_token` | all |
| `secrets/mcp_tick_token` | `strategy_tick`, `strategy_report`; for a scheduled job |
| `secrets/mcp_read_token` | `get_policy`, `get_info`, `get_balance`, `list_outgoing`, `get_outgoing_by_hash`, `strategy_report` |

An installation made before these two files needs `scripts/init-secrets.sh`
once before the next `docker compose up`.

One process serves all sessions. They share the Phoenixd client and the vault,
so a batch that one session prepared can be committed from another. Limits:

- `Host` must be `127.0.0.1:<port>`, `localhost:<port>` or `mcp:8790` (the
  [`claude` service](#claude-code-in-the-stack)); an `Origin` header, if
  present, must be a loopback origin.
- A request body is at most 1 MiB.
- At most 16 sessions are open. A session with no request for 30 minutes is
  closed.
- `docker compose stop` waits up to 120 s for a payment in progress and 10 s
  for other calls.
- `GET /health` answers without a token.

### DCA strategy

The vault buys one token with another, once per interval, without a person or
a model in the loop. The amount is the plan's, unless a [goal](#goal) allows
catching up. It needs a configured vault and a
policy whose `swaps` list the pair.

The operator writes the mandate, `strategy/dca.yaml` (copy
[`strategy/dca.example.yaml`](strategy/dca.example.yaml); the file is not in
git). The directory is mounted read-only, and the file is read before every
tick. No file means no DCA. The mandate only narrows: pair, largest purchase,
shortest interval, total budget, lowest rate, end date (`valid_until`) and when
a purchase is settled (`confirm`).

| Tool | Does |
|---|---|
| `strategy_set` | Creates or replaces the plan: `amountIn`, `intervalMinutes`, `budget`, inside the mandate. |
| `strategy_tick` | Settles the last purchase, then buys if one is due. |
| `strategy_report` | Mandate, plan, state, pauses, sums, the newest ticks, the vault balances and, with a [goal](#goal), its outlook. |
| `strategy_pause`, `strategy_resume` | Pause and lift it. A payment already started is not cancelled. |

#### Goal

A `goal` block in the mandate says what has to be done by when. Without it
nothing here applies. All fields are required:

```yaml
goal:
  kind: spend              # spend: spend token_in; receive: get token_out
  amount: "20000000"       # base units of that token
  deadline: "2026-12-12T00:00:00Z"
  catch_up: false          # may a purchase be larger or sooner than the plan
  priority: price          # price | deadline | amount: what must not give
  tick_every_minutes: 5    # how often the tick is called
```

Progress counts confirmed purchases under the mandate `id`: the amount spent,
or for `receive` the sum of their `minimumOut`. A revert that is not final is
no progress, but it can still turn into a purchase, so its amount is not
bought again (`held`); while it covers the rest, the tick skips `goal_held`.
A reached goal skips `goal_reached`. To extend, raise `valid_until` and
`deadline` and keep the `id`; a new `id` starts a new budget and progress.

The plan is the usual pace. A purchase differs from it only in these cases
(`sizing`):

| Case | Amount | Interval |
|---|---|---|
| less of the goal or of the plan's budget is left than a case below would buy | what is left | as in that case |
| the plan's pace is enough, `catch_up: false`, no slot before the horizon, or unknown progress | the plan's | the plan's |
| the pace is too slow | what is left, divided by the slots, up to the cap | the plan's |
| too slow even at the cap | the same over the slots of the shortest interval, not under the plan's amount | `min_interval_minutes` |

The cap is the smallest of `max_amount` of the mandate and `max_batch` and
`ask_above` of the asset in the policy, and never under the plan's amount. With
`priority: deadline` the catch up counts on four fifths of the slots, to keep a
reserve; with `amount` it goes on after the deadline, until `valid_until`. The
horizon is the earlier of `deadline` and `valid_until`. Call the tick (cron)
more often than the interval: set `tick_every_minutes` to that period, because
a purchase happens at the first call after the interval has passed.

What is left of a `spend` goal is bought as exactly that input, and the fee in
sats is paid in full however small it is. A `receive` goal counts only
`minimumOut` and sizes its input by `min_rate`; a small last purchase may be
refused.

A goal pauses only where a person must decide:

| Pause | When | Lifted by |
|---|---|---|
| `rate` | three refusals by price in a row, by the mandate or the policy | `strategy_resume` (the choice to wait), or an edit of the mandate |
| `deadline` | the deadline passed, the goal is not reached, `priority` is not `amount` | the operator, in the file |

The series counts refusals at `prepare_swap` and at the reservation. A refusal
at `commit` stops that purchase but does not count. Only a purchase that passes
both price floors resets the series. Unless `priority` is `amount`, no new
payment starts once the deadline has passed, even if it passed during the tick;
a payment already started is settled as usual.

With a plan, `strategy_report` has a `goal` block: progress and what remains,
the plan's and the next amount and interval (`sizing` says why they differ,
`cappedBy` what limits them), slots until the horizon, what is reachable,
`conflicts`, `options` with numbers (those that give up what `priority`
protects come last, marked `against_priority`), the price gap of the last
price refusal, and how many purchases the sats budgets still cover. It is an
estimate under the listed `conditions`, not a permission, and a purchase in the
last slot may be confirmed after the deadline. `deadline`, `maxAmount` and
`intervalMinutes` as parameters ask "what if": the answer is in
`goal.assumed`, and nothing is stored. A plan outside the mandate, assumed or
real, is the conflict `plan_outside_mandate` with `planError`, and nothing is
reachable with it.

A purchase is a `prepare_swap` and a `commit` that the policy judges like those
made by hand, with the same sats and asset budgets. No approval dialog exists
in a tick: an `amountIn` over `ask_above` of the asset is refused. A batch of a
tick cannot be committed by hand.

Something has to call the tick. With cron:

```cron
*/5 * * * * /path/to/Agent-Firebird/scripts/strategy-tick.sh >>/var/log/firebird-tick.log 2>&1
```

The script uses `secrets/mcp_tick_token` and prints the answer. It exits with 1
only when the call itself fails (no answer, an HTTP error or a tool error). A
skipped tick (`reason`) and a refused or failed purchase (`tick.outcome`,
`tick.code`) exit with 0: read the output.

Recovery. A tick stays `open`, and nothing new is bought, until a receipt that
Helios confirms (and that is final with `confirm: finalized`) closes it, or the
fee is known to have failed. Nothing is signed again for it. A revert gives the
budget back only when it is final.

| Pause | Lifted by |
|---|---|
| `agent` | `strategy_resume` |
| `failures`: three reverts or failed fee payments in a row | `strategy_resume` |
| `rate`, `deadline` | with a [goal](#goal) only, see there |
| `mandate` (`enabled: false`), `expired` | the operator, in the file |
| `unknown`: a tick not settled for a day | the operator, below |

Close an `unknown` tick after you checked the chain and the payment; a missing
receipt alone does not mean that it failed:

```bash
docker compose stop mcp
docker compose run --rm --no-deps mcp node dist/strategy/resolve-cli.js USER_OP_HASH bought "what you checked"
docker compose up -d mcp
```

Use `failed` in place of `bought` if the purchase did not happen.

It writes to the vault audit log and names the sats hold that is left, for
`holds-cli.js release`.

Paper: with `commit: {mode: paper}` in the policy a tick quotes and is judged,
but signs and pays nothing, and counts against a virtual budget. With the
global `mode: paper` there is no quote either: it checks the schedule and the
virtual budget, not that the swap would work.

### Separate agent user

With HTTP the agent needs the URL and the token only. To keep it away from
Docker and the secrets, run it as an OS user that is not in the `docker` group
and cannot read this checkout's `secrets/` directory (mode `0700`). Give that
user a copy of the token and nothing else. This is a change on the host that
the operator makes; the stack does not do it.

### Claude Code in the stack

The `claude` service (profile `agent`) runs Claude Code in a container, so the
agent does not run on the host. It is on the network `agent` with `mcp` only:
it has no route to phoenixd or Helios, no host folders and no Docker socket.

| Item | Value |
|---|---|
| Image | `claude/Dockerfile`, `@anthropic-ai/claude-code` pinned in `claude/package-lock.json` |
| MCP servers | `CLAUDE_MCP_CONFIG` (default `claude/managed-mcp.json`: only `firebird` at `http://mcp:8790/mcp`), mounted as `/etc/claude-code/managed-mcp.json`. The agent and the console cannot add servers. See [Add MCP servers](#add-mcp-servers). |
| MCP tokens | `secrets/mcp_auth_token` (`firebird`) and `secrets/claude_mcp_tokens` (other servers), read by a `headersHelper` on each connection. They are not in the configuration. |
| Anthropic credential | `secrets/claude_credential`: an API key or an OAuth token from `claude setup-token` |
| Instructions | `/etc/claude-code/CLAUDE.md` (testnet, policy refusals are final, reconcile unknown payments) |
| Volumes | `claude_home` (`/home/node`: settings, sessions), `claude_workspace` (`/workspace`) |

```bash
# Once: store the credential. The prompt does not show it.
scripts/init-secrets.sh --claude
# Start the stack, then the agent in this terminal.
docker compose up -d
docker compose run --rm claude
# One prompt, no session:
docker compose run --rm claude -p "Show the policy and the balance"
```

Claude Code asks before each tool call, as on the host. The MCP server asks
again for spends above the [approval](mcp/README.md#approval) limits. The
container has Internet access for the Anthropic API.

#### Add MCP servers

The server list is a setup step on the host, not a console command. When a
managed MCP file is present, `claude mcp add` stops with "enterprise MCP
configuration is active". This prevents the agent from adding servers itself.

```bash
cp claude/managed-mcp.json claude/managed-mcp.local.json   # git-ignored
echo 'CLAUDE_MCP_CONFIG=./claude/managed-mcp.local.json' >> .env
```

Add the servers to `claude/managed-mcp.local.json`, next to `firebird`:

```json
{
  "mcpServers": {
    "firebird": { "type": "http", "url": "http://mcp:8790/mcp",
                  "headersHelper": "/usr/local/bin/firebird-mcp-headers" },
    "example":  { "type": "http", "url": "https://mcp.example.com/mcp",
                  "headersHelper": "/usr/local/bin/mcp-token-header" }
  }
}
```

- Bearer token: set `headersHelper` to `/usr/local/bin/mcp-token-header` and
  store the token with `scripts/init-secrets.sh --mcp-token example` (prompt
  does not show it). The helper finds the token by the server name.
- OAuth server: leave out `headersHelper` and log in with `/mcp` in the
  console. Claude Code keeps the token in the `claude_home` volume.
- stdio server: its program must be in the image (the root file system is
  read-only), so add it to `claude/Dockerfile`.
- The container reaches only `mcp` and the Internet, not host ports.

Start a new session to apply the list: `docker compose run --rm claude mcp list`.

### Connect over stdio

For a client that starts a command, the stdio bridge passes its messages to the
running HTTP endpoint, so it shares the vault and the budgets of that process.
The token stays in the container:

```json
{
  "mcpServers": {
    "firebird": {
      "command": "docker",
      "args": ["exec", "-i", "agent-firebird-mcp-1", "node", "dist/bridge.js"]
    }
  }
}
```

`scripts/connect-stdio.sh claude|codex|qwen` registers this entry as `firebird`
in the user scope of that client, with a tool timeout of 600 s, and checks the
exchange. It asks before it replaces another `firebird` entry, such as the HTTP
one of `connect-mcp.sh`. `desktop` prints the fragment for a desktop client and
`doctor` reports docker, the container and each client. `FIREBIRD_CONTAINER`
names another container.

`docker exec agent-firebird-mcp-1 node dist/bridge.js --check` answers with the
number of tools. The bridge repeats a request only when the server refused it
unrun because the session was gone. An answer that never arrived is reported as
an unknown outcome.

`scripts/build-mcpb.sh` (needs `zip`) builds `dist/firebird.mcpb`, a bundle for
desktop clients on macOS and Windows that runs the same command. It installs
nothing: start the stack with `scripts/setup-mcp.sh` first. The container name
is that of the default Compose project `agent-firebird`.

#### Separate process

A client can still start a separate stdio process inside the running container.
This needs access to Docker, which is root access to the host. Use the absolute
repository path for `--project-directory`.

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

Each such connection has its own MCP process and its own vault state. The
service reads the Phoenixd password from a mounted secret and connects to
`http://phoenixd:9740`. `MCP_TRANSPORT` selects the transport: `stdio` is the
default of the program, and the Compose command sets `http`.

Set `SATSBRIDGE_URL` (and `SATSBRIDGE_INSTANCE`, default `sepolia`) in `.env`
and recreate `mcp` to enable the vault tools for an external lnurl2evm testnet
deployment. Without it they are listed and answer that the vault is not
configured. Vault balances use Helios on Sepolia. See the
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
# Optional amount for each direction, at most max_payment_sat (100).
E2E_AMOUNT_SAT=100 docker compose --profile e2e run --rm --build mcp-e2e
```

The runner starts the real MCP executable over stdio. It pays a BOLT11 invoice
in both directions, creates and decodes an offer, and has the peer pay a
`descriptionHash` invoice that it then finds with `list_incoming` by external
ID. It runs in `enforce` mode with
[`mcp/policygate.e2e.yaml`](mcp/policygate.e2e.yaml) and checks that a payment
over `max_payment_sat` is refused and not sent. Each payment requires a settled sender record and a matching paid receiver
record with the expected hash and amount.
Missing funding or failed settlement produces a nonzero exit status.

The [testing specification](docs/testing.md) lists each step, its pass criteria
and its cost.

Invoice payment hashes are printed before sending. If a run is interrupted or
reports an unknown outcome, reconcile those hashes on the sender before starting
a new run. A new run creates new invoices.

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
The CLI refuses RPCs that report a chain other than Sepolia. It supports five
commands; amounts are integer wei, not ETH decimals:

```bash
# Address and finalized ETH balance of the test wallet.
docker compose --profile vault-test run --rm eth-wallet status

# Finalized vault code, ETH balance, owners and threshold.
docker compose --profile vault-test run --rm eth-wallet vault SAFE_ADDRESS

# The Safe check that the vault runs before it signs: proxy code, singleton,
# two owners, threshold, modules, guard and fallback handler. Needs Helios.
docker compose --profile vault-test run --rm eth-wallet safe-state SAFE_ADDRESS

# Fund the vault with 0.001 ETH plus the sender's gas cost.
docker compose --profile vault-test run --rm eth-wallet send SAFE_ADDRESS 1000000000000000

# Verify successful inclusion and whether the receipt is finalized.
docker compose --profile vault-test run --rm eth-wallet receipt TRANSACTION_HASH
```

To test the MCP vault flow, set `SATSBRIDGE_URL` and run
`docker compose up -d --build mcp`. A prepared operation lives in the MCP
process, so do not restart `mcp` (or end a stdio session) between these steps:

1. Add the CLI wallet address to `mcp.evm.recipients` in
   [`mcp/policygate.yaml`](mcp/policygate.yaml) and recreate `mcp`. Call
   `vault_status` and inspect that address with the CLI `vault` command. If
   undeployed, prepare a transfer of `0` native to the CLI wallet, then call
   `commit` with its identifier. This spends testnet Lightning fees.
2. Fund the returned Safe with CLI `send`, then check its receipt.
   `get_vault_balance` reads the latest Helios block and the CLI the finalized
   one: compare them after `finalized` is true.
   A deployed vault should report two owners and threshold `2`.
3. Prepare a native transfer of `1000000000000000` back to the CLI wallet's
   address. Inspect the plan, commit it, and verify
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
`v0.9.3` plus the LNURL-auth hardening for LNURL-AA vaults (commit `41596e0`):
a legacy refusal list on `POST /lnurlauth` and the new `POST /lnurlauth/safeop`.
Both work only with `--lnurl-aa-policy-file`. Without that option the fork
acts as upstream.

- The stack starts phoenixd **without** a policy file. The vault host
  `mcp.satsbridge.com` does not yet send the login preimage
  (`_ext_sb_k1pre`), so a policy that lists it refuses every vault login.
  Add the policy after the vault sends the preimage and the MCP calls
  `/lnurlauth/safeop` (step 8 of the fork's hardening plan).
- `scripts/compare-phoenixd.sh` compares the fork image with the stock image on
  three new testnet3 wallets with one seed, one after the other. It pays
  nothing. Results: [phoenixd fork verification](docs/phoenixd-fork-verification.md).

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
Compose smoke, live Lightning E2E, the Ethereum CLI and the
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
offers, incoming history,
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
