# phoenixd fork verification: 41596e0 against stock 0.9.3

Date: 2026-12-04. Fork commit `41596e01d9d7fa6ab00077b5a67356eec287fd58`
(branch `firebird`, "hardened lnurl-auth for vault ops"). Stock image:
`acinq/phoenixd:0.9.3` (pinned digest in `docker-compose.yml`). Vault:
the lnurl2evm instance `https://mcp.satsbridge.com`, instance `sepolia`
(Bitcoin testnet3 invoices, Sepolia Safe).

## Result

| Area | Result |
|---|---|
| Without a policy file, the fork acts as stock | Pass (17 checks) |
| With a policy file, the login gate and `/lnurlauth/safeop` act as planned | Pass (15 checks) |
| An invalid policy file stops phoenixd | Pass |
| The fork opens the live wallet that the stock image made | Pass |
| Live payments between the fork and the stock peer | Not run, see [Open](#open) |

## Method

`scripts/compare-phoenixd.sh` (files in `phoenixd/compare/`) makes a new
testnet3 seed and runs three wallets with it, one after the other: `stock`,
`fork` (no policy) and `policy` (the fork with a policy for
`mcp.satsbridge.com`). One seed in two running wallets makes them fight for
the LSP connection, so only one runs at a time. Later phases compare with the
answers that `stock` recorded. The script pays nothing and removes all
containers, volumes and the seed.

## Fork without a policy

| Check | Result |
|---|---|
| Same seed gives the same `nodeId` | Same |
| Version | stock `0.9.3-66420de`; fork `0.9.4-SNAPSHOT-41596e0` (see note 1) |
| `getinfo`, `getbalance`, `listchannels`, `payments/incoming`, `payments/outgoing`, `getoffer`, `getlnaddress` | Same status and fields |
| `createinvoice` | Same fields |
| `decodeinvoice` of the stock invoice | Same bytes |
| Vault login (`action=register`) on `mcp.satsbridge.com` | Both sign; the vault confirms both |
| Safe address and owner address that the vault gives | Same for both (same LNURL-auth key) |
| LNURL-auth for a host that is not listed | Same answer |
| `POST /lnurlauth/safeop` | stock 404; fork 400 "lnurl-aa is not enabled" |

## Fork with a policy

The policy lists `mcp.satsbridge.com`, instance `sepolia`, and the service
owner of the vault (the Safe owner that is not the wallet key).

| Check | Result |
|---|---|
| Vault login from the live vault (no `_ext_sb_k1pre`) | Refused: "missing login preimage"; the vault gets no signature |
| `action=auth`, `action=link` | Refused |
| Duplicate `k1`; `sig` already in the URL | Refused |
| `k1` not bound to `_ext_sb_k1pre` | Refused |
| `k1 = LoginK1(host, pre)` with its preimage | Passes the gate (the vault then answers that it does not know the session) |
| Host not in the policy | Same answer as stock |
| `safeop`, empty body | 400 |
| `safeop`, owners without this wallet's key | 403 at S2, nothing signed |
| `safeop`, the vault's real owners and Safe, random `k1` | 403 at S4: S2 (key) and S3 (CREATE2 Safe address) match the vault's Safe; nothing signed |
| Audit file | One line for each refusal; `safeop.intent` with the summary and the key fingerprint, no key and no signature |
| Unknown field in the policy | phoenixd stops at startup (exit 1) |

## Live stack bump

- Before the bump: volume `agent-firebird_phoenixd_testnet_data` backed up
  (outside the repository).
- After the bump, phoenixd runs `0.9.4-SNAPSHOT-41596e0` on the same volume:
  same `nodeId`, one channel in state `Normal`, balance unchanged (475046 sat).
- The stack starts phoenixd **without** a policy file (see note 2).
- All services healthy: `phoenixd`, `mcp`, `helios-rpc`, `helios`.

## Notes

1. The `firebird` branch has the upstream commit "Back to SNAPSHOT" after
   `v0.9.3`. It changes only `gradle.properties`, so the fork shows
   `0.9.4-SNAPSHOT-<commit>`. The code base is `v0.9.3`.
2. The live vault does not send `_ext_sb_k1pre` yet, and it refuses `ver=2`
   (HTTP 422 "Unknown ver query value"). With a policy that lists it, every
   vault login fails. Enable the policy only after the lnurl2evm plan, steps
   2 and 3, is deployed.
3. For step 8 (clients call `/lnurlauth/safeop`): the vault sends
   `accAbstParams.saltNonce` and `threshold` as BigInt JSON (`"0n"`, `"2n"`).
   phoenixd accepts only decimal or `0x` hex strings, so the client must
   convert them.
4. In the vault events, `prepareLogin.counterpartyAddress` is the wallet's own
   owner address (the counterparty of the vault), not the service owner. A
   policy with that address as `serviceOwner` makes phoenixd refuse at S2
   ("serviceOwner is this wallet's own key").

## Open

The live E2E (`docker compose --profile e2e run --rm mcp-e2e`) stopped at the
first payment: the E2E policy refused it (`daily_budget`, 3478 of 2000 sat in
24 hours, from the payment tests of 2026-12-03 and 2026-12-04). Phoenixd got
no payment request. Run it again when the 24-hour history is below the budget.
