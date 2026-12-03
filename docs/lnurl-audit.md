# LNURL vault audit and verification — 2026-12-03

Reference: the LNURL vault implementation, commit
`483fd9801fe38f62bb149851425a92b86b21730b`. Inspected the six
`src/lnurl2evm` modules and their session, batch, Phoenixd and validator callers.
The source checkout was left unchanged. Dependencies and coverage ran in
`/tmp/firebird-reference` using its locked versions on Node 24.22.1.

## Reference results

All **28 suites / 576 tests passed**. Jest measured these source modules:

| Module | Lines | Branches |
|---|---:|---:|
| effects | 97.14% | 93.33% |
| events | 100% | 100% |
| lnurl | 94.11% | 88.88% |
| prepare | 58.62% | 55% |
| receipts | 93.47% | 78.78% |
| session | 86.31% | 73.03% |
| Total | **86.94%** | **75.40%** |

Reproduce from a disposable copy of the reference (its Jest dependency cache
must be writable):

```bash
npm ci --ignore-scripts
npm test -- --runInBand --coverage \
  --collectCoverageFrom='src/lnurl2evm/**/*.ts' \
  --coverageReporters=text --coverageReporters=json-summary
```

## Findings and changes

1. **High: host comparison does not bind callback transport.**
   `lnurl.ts:assertLoginLnurl`, `session.ts:assertOwnHost`, and
   `tools/batch.ts:assertSigningLnurl` compare `URL.host`. A URL such as
   `http://localhost:8443` passes a pin for `https://localhost:8443`.
   Reproduced by calling the reference login validator with that encoded URL.
   Firebird validates HTTP(S), forbids credentials/fragments, requires HTTPS
   outside loopback/Docker service names, and compares the complete origin.
   Signed challenges must be exactly 32 bytes, unambiguous and bound to the
   validated hash/action. A login may carry only `_ext_sb_prepare=no` and
   `_ext_sb_type=userOp`; other `_ext_*` parameters, and any of them on an
   operation, are refused.
2. **High: redirects can escape the validation boundary.**
   The reference SSE, preparation and receipt requests omit `redirect: error`.
   A same-origin redirect can carry a bearer into an unvalidated path, and a
   scheme downgrade loses the intended protected transport. Firebird refuses
   redirects on all vault HTTP requests. Backend URLs cannot choose another
   origin. HTTP response and SSE buffers have a 1 MiB ceiling and deadlines.
3. **Medium: deployment consistency is checked only indirectly.**
   The reference batch check compares calldata, sender and hashes, but does
   not compare `factoryData` to a locally constructed canonical initializer.
   EntryPoint still binds the sender, so a changed initializer generally fails
   deployment rather than creating a different Safe at the same address. That
   failure can still cost the Lightning fee; it should be refused before payment. Firebird constructs and compares the exact factory
   call, refuses extra modules/setup/payment, and checks the signature's
   validity prefix. The independently recorded Sepolia fixture anchors both
   operation hashes; the recorded Safe fixture anchors CREATE2 and owner
   derivation. Viem handles ABI/EIP-712 encoding instead of handwritten hashes.
4. **Medium: invoice lifetime is treated as remaining time.**
   The reference computes expiry as preparation time plus `expirySeconds`.
   An old invoice can therefore remain locally eligible after actual expiry.
   Firebird derives the absolute deadline from the BOLT11 timestamp and
   expiry tag, applies a margin and caps preparation lifetime at five minutes.
5. **Low: invalid mixed-case Bech32 is normalized into validity.**
   The reference decoder lowercases before checksum verification. Reproduced
   with an uppercase prefix and lowercase payload. Firebird preserves case
   for Bech32 verification and validates UTF-8 rather than replacing bad bytes.
6. **Recovery and test gaps.** Preparation error branches have only 55%
   coverage. Firebird tests HTTP failure, invalid responses, origin changes,
   modified operations, fee limits, stale invoices, signing/audit failures,
   concurrent commits, payment uncertainty, and missing/malformed/reverted
   receipts. An unknown payment without a record remains unknown; a later
   explicit commit reconciles it without blindly paying again.

7. **Dependency advisories in the reference lockfile.** `npm audit --omit=dev`
   flags 10 production dependencies (6 high, 4 moderate). The complete audit
   flags 36 including development dependencies (2 critical, 6 high, 28 moderate).
   This includes SDK HTTP transport/body-validation advisories, Zod constrained
   collection exhaustion and `ws` automatic-pong memory exhaustion. Advisory
   counts are not proof that every issue is exploitable in this deployment.
   Firebird's resolved SDK 2.4.0, Zod 4.6.7 and overridden `ws` 8.23.1 produce
   zero reported production vulnerabilities. The sibling lockfile was not changed.

The implementation is limited to the requested LNURL vault path. It does not
port reference swap quoting, token pricing, spending policy or HTTP MCP hosting.
The existing twelve Phoenixd tools remain available, with stricter LNURL-auth
input validation. The five vault tools are enabled only by `SATSBRIDGE_URL`.

Protocol references: [LNURL encoding](https://github.com/lnurl/luds/blob/luds/01.md),
[LNURL-auth](https://github.com/lnurl/luds/blob/luds/04.md),
[viem wallet client](https://viem.sh/docs/clients/wallet).

## Firebird verification

Run `cd mcp && npm ci --ignore-scripts && npm test`. Coverage uses Node's V8
engine over compiled production JavaScript; it excludes test fixtures. Jest
source instrumentation and V8 line counts differ, so percentages are not an
identical-denominator comparison. The executable startup wrapper is exercised
by the Docker smoke check, rather than a unit test with mounted secrets.

The suite passes **106 tests**. V8 reports **99.09% line coverage and 89.74%
branch coverage** over imported production modules. Vault module line coverage:
client 98.53%, LNURL 100%, security 100%, session 99.40%, constants 100%.
The original Phoenixd tests, the new MCP discovery/call tests, and adversarial
vault fixtures all run in the same Node test command. `npm audit --omit=dev`
reports zero vulnerabilities with the patched `ws` override. The pinned Docker
image builds and initializes over stdio with 12 tools by default and 17 when
vaults are enabled. Compose (default and E2E), yamllint, ShellCheck, hadolint,
actionlint and a staged gitleaks scan pass. The sole scan exception marks the
recorded **public** secp256k1 fixture key, not a private key or API credential.
A read-only check against deployed Phoenixd 0.9.3 confirmed that both node
information and invoice decoding use `testnet3`, and decoding returns the
invoice lifetime (1800 seconds for the recorded fixture).

## Remaining trust and recovery limits

The initial backend identity still needs trust: a backend announces both owner
keys. Set an independently verified `SATSBRIDGE_SAFE_ADDRESS` to avoid trusting
its first announcement. Otherwise a create-if-absent pin records the first
accepted account and rejects subsequent changes, including across processes.

Prepared operations and commit locks are per process; the audit and identity
pin persist on the `vault_data` volume. After a process loss, reconcile payment
hashes and receipts before preparing again. There is no automatic replay or
cross-process spend lock. Direct wallet tools have the same trusted-operator
spending authority as before; vault CALLs also have full asset authority.

Backend receipts are reports, not independently verified proofs. Finalized
balance reads use Helios. No funded external vault payment was made during
these local fixture tests; a live vault test needs a reachable deployment and
funded testnet wallets. Lightning routing fees are outside the invoice cap,
and a reverted EVM operation does not refund its Lightning fee.

## Ethereum client verification

The dedicated `vault-test` Compose profile adds only a one-shot CLI. It reuses
viem, reads its signing key from `/run/secrets/eth_wallet_key`, and connects to
Helios. `status` and `vault` read finalized balances/state; `send` fills standard
RPC fields locally, signs a Sepolia EIP-1559 transaction, prints its hash before
broadcasting and disables automatic retries. `receipt` rejects reverts and
reports whether inclusion is finalized. Reads do not require opening the key.

**114 tests pass** after adding the Ethereum client and an HTTP session-recovery
regression check. The seven wallet tests cover
account reads, deployed/undeployed Safe inspection, signature recovery and
chain/recipient/value checks on serialized transactions, broadcast uncertainty,
receipt finality/reverts, wrong-chain refusal, invalid input and invalid keys.
Rejected HTTP 401/422 responses now invalidate the old bearer. The recovery
regression checks this behavior while the SSE connection is still open.
V8 reports **98.34% lines / 90.28% branches** across imported production modules.
The CLI module has 89.90% line coverage and 95% branch coverage; its executable
wrapper is also exercised by the live container checks below.

Read-only checks on 2026-12-03:

- `scripts/init-secrets.sh --eth-wallet` created a separate git-ignored key.
- `docker compose --profile vault-test run --rm --build eth-wallet status`
  returned Sepolia chain 11155111, a public account address and zero balance.
- CLI `vault 0xD77Ae6d44C6f3808D8253cfCA836efBF12743689` read a deployed Safe
  through Helios at finality: two owners, threshold 2, balance
  3639999999999993 wei. The owners match the recorded public Safe fixture.

- CLI `vault 0xaf150d373B583B72867bd81fA961659DE9d9a80c` also read the
  deployed Safe from the independent live Sepolia operation fixture: two owners,
  threshold 2 and 489999999999999999 wei.
- The pinned-image CI command passes all 114 tests with `--network none`.
  Default, E2E and `vault-test` Compose configurations pass. A structural check
  confirms the wallet is absent by default, joins only `evm`, mounts only its
  own secret, exposes no port, and retains the container security restrictions.

The account is unfunded. Native send/broadcast and receipt handling were tested
with a local JSON-RPC fixture; no live ETH or Lightning payment was made. Follow
the root README's funding/round-trip steps to test a funded vault. Keep sends
serial and wait for finality because Helios does not expose a trusted pending
nonce pool. No Anvil, extra node, key-management service or wallet UI was added.

## Reference update, 2026-12-03

The reference moved to commit `e3a799d`. Its new vault-relevant change is
the instance name (`SATSBRIDGE_INSTANCE`): a Bitcoin testnet3 deployment is
`sepolia`, and `testnet` on satsbridge.com bills mainnet Lightning. Firebird
now uses the configured instance (default `sepolia`) and binds it in the
identity pin. See the
[second review](mcp-security-review.md#second-review-and-reference-comparison-2026-12-03).
