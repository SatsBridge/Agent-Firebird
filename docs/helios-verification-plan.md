# Helios verification plan for the vault

Date: 2026-12-03. Status: approved for planning, not started.

Inputs:

- Firebird MCP at commit `5821b2d`: `mcp/src/vault/client.ts`, `session.ts`,
  `security.ts`, `constants.ts`; the `eth-wallet` CLI (`mcp/src/eth-wallet.ts`).
- Helios 0.12.1 on Sepolia, as in `docker-compose.yml`.
- [Policy engine plan](policy-engine-plan.md), stage 2.

## 1. Goal

The vault tools use Ethereum state that Helios verified against the beacon
chain, not only reports from the lnurl2evm backend. Four checks:

1. Safe state before `commit`.
2. The `deployed` flag.
3. Receipts.
4. Balance in `prepare_batch`.

## 2. Today

The MCP calls Helios in one place only: `get_vault_balance`
(`eth_getBalance` at the finalized block, `vault/client.ts:132`).

| Data | Source today | Verified? |
|---|---|---|
| Safe address, operation hashes, calldata, factory data, gas limits | Calculated locally | Not necessary: pure calculation |
| `deployed` | Backend login (`accAbstDeployed`, `session.ts:82`); set after a backend receipt (`client.ts:230`) | No |
| `commit` result, `get_receipts` | Backend event stream and receipts endpoint | No |
| Owners, threshold, modules, guard, fallback handler on chain | Not read | No |
| Balance before a batch | Not read | No |

The `eth-wallet` CLI already reads code, balance, owners, threshold and receipts
through Helios, so these methods work with Helios 0.12.1.

## 3. Threat model

The Safe is 2-of-2: our key (signed by Phoenixd) and the service key. A change to
the Safe state needs a signature from our key. So a change that we did not
expect has one of these causes:

| Cause | Example | Which check finds it |
|---|---|---|
| Our server signed a call to the Safe itself | `prepare_batch` with `to` = Safe and `enableModule`, `swapOwner`, `setGuard`, `setFallbackHandler` or `changeThreshold`. Step 1 of this plan prevents it (done). | 1 |
| A bug in our checks | A wrong calldata comparison | 1 |
| The key is used outside the MCP | A direct Phoenixd `/lnurlauth` call with the password from the host (H3) | 1, by state only, not by movement of funds |
| A login signature used as an owner signature (also `lnurl_auth` before `b9cfb12`) | A hostile backend sends an operation hash as the login `k1` | 1, by state only |
| The backend reports a wrong `deployed` value | Factory data on a deployed Safe: the operation reverts and the Lightning fee is lost | 2 |
| The backend reports a wrong result | Success for an operation that failed or never happened | 3 |
| The batch moves more than the Safe holds | The operation reverts and the fee is lost | 4 |

The trust root is the Helios checkpoint (README: `HELIOS_CHECKPOINT`).
This plan does not change it.

## 4. Common design

New module `mcp/src/vault/chain.ts`, class `ChainVerifier`. The vault client uses it.
Stage 2 of the policy plan uses the same results as snapshot fields.

| Rule | Detail |
|---|---|
| RPC identity | At startup, `web3_clientVersion` must name Helios. If not, the vault does not start, unless `VAULT_ALLOW_UNVERIFIED_RPC=true`. With that flag, every result carries `verified: false`. This is a configuration check, not a protection: the RPC names itself. |
| Freshness | The latest block must be at most 5 minutes old. If not: `evm_state_stale`. The README notes that the Helios head can stop. |
| One block per check | Read the latest block number once. Read every value of one check at that block, so that the values agree. |
| Block tags | Safe state, `deployed` and balance: the latest verified head (about 50 s behind). Receipt finality: the finalized block (about 13 min behind). |
| Fail closed | The default. `prepare_batch` and `commit` deny when a check cannot run, so Helios lag or an outage stops the vault. There is no unverified fallback. `get_receipts` returns the receipt with `verified: false` and the reason. |
| Errors | Fixed messages as `VaultError`. No upstream bodies. Timeout 15 s, no retry, as today. |
| Audit | Each `commit.intent` record gets the block number and the results of the checks. |

## 5. The checks

### 5.1 Safe state before `commit` (deployed Safe only)

| Read | Expected |
|---|---|
| `eth_getCode(safe)` | `keccak256` equals the SafeProxy 1.4.1 runtime code hash. Pin it in `constants.ts`. A test derives it from the runtime part of `PROXY_CODE`. |
| `eth_getStorageAt(safe, 0)` | The singleton `PINNED.safeSingletonAddress` |
| `getOwners()` | The same two owners as the login (`safe.owners`), in any order |
| `getThreshold()` | 2 |
| `getModulesPaginated(0x…01, 10)` | Only `PINNED.safe4337ModuleAddress`, and the next pointer is the sentinel `0x…01` |
| `eth_getStorageAt(safe, 0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8)` (guard slot) | Zero |
| `eth_getStorageAt(safe, 0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5)` (fallback handler slot) | `PINNED.safe4337ModuleAddress` (the `setup` call sets it) |

The slots are `keccak256("guard_manager.guard.address")` and
`keccak256("fallback_manager.handler.address")`, computed with viem.

When:

- `prepare_batch`: early. A mismatch denies before the backend makes a fee invoice.
- `commit`: again, before the intent record and the signature. This result is the one that counts.
- `vault_status`: report only (`safeState: "ok" | "mismatch: <field>"`).

A mismatch gives `safe_state_mismatch` with the field name. Nothing is signed or paid.

### 5.2 The `deployed` flag

- `eth_getCode(safe)` at the latest head: empty code means "not deployed".
- It must agree with the backend's `deployed` value, and with the operation:
  an operation has factory data only if the Safe is not deployed.
- A mismatch denies `commit` before the fee is paid (`deployment_mismatch`).
- If the backend says "deployed" and the chain has no code, the cause can be
  Helios lag just after the deployment. The message says "retry in about one minute".
- After a successful first operation, the client sets `deployed` only when
  Helios shows the code. It does not use the backend receipt for this.

### 5.3 Receipts

For each receipt from the backend (the `commit` result and `get_receipts`):

1. `eth_getTransactionReceipt(transactionHash)` through Helios.
2. The block number agrees with the backend value.
3. One log has: address = `PINNED.entryPoint`; topic 0 =
   `0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f`
   (`UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)`,
   EntryPoint 0.7); topic 1 = the `userOpHash`; topic 2 = the Safe address.
4. The decoded `success`, `actualGasCost` and `actualGasUsed` agree with the backend values.
5. `finalized: true` when the block is at or below the finalized block.

Output fields: `verified` (`true`, `false`, or `pending` when Helios does not
have the block yet), `finalized`, and `mismatch` with the field name.

- `commit` returns the backend result with `verified`. Because of the Helios lag,
  `pending` is normal for about a minute. `get_receipts` reports the result later.
- A mismatch is an error: the tool text says so, and the vault audit gets
  `receipt_mismatch`. The `get_receipts` description no longer says "not
  independently verified" for verified rows.
- Helios serves receipts only for the last 8191 blocks (about 27 hours). Older
  rows get the status `out_of_window`, not `pending`.
- `get_receipts` verifies at most 20 rows per call, newest first, within 60 s in total.
- This uses the logs in the verified receipt. `eth_getLogs` is not necessary.

### 5.4 Balance in `prepare_batch`

- Native value: the sum of `value` over all calls must be at most
  `eth_getBalance(safe)`. This also works for a Safe that is not deployed yet
  (funds at its future address).
- ERC-20: for each call that decodes exactly as `transfer`, or `transferFrom` with `from` = Safe
  (canonical encoding, as in the reference's `token-call.ts`), the sum per token
  must be at most `balanceOf(safe)` through `eth_call` at the same block.
  Other calldata is not checked here.
- This is a conservative heuristic. A swap or a deposit inside the batch followed
  by a transfer gives a false denial. It does not protect against chain changes or
  parallel operations.
- It reserves nothing: two prepared batches can each pass alone, and the second
  loses its fee. Accepted for now.
- Gas needs no ETH: every operation has a paymaster (`security.ts` refuses a zero paymaster).
- A failure denies with `insufficient_balance` and the token. `commit` checks it again,
  because the balance can go down between the two calls.

## 6. Step 1: no call to the Safe itself

Done in `87a8db4`.

This is a small change in `vault/security.ts` call validation, and it comes first:
a call whose `to` is the Safe address is denied (`self_call`), after the login and
before the prepare request, and again before `commit` signs. It closes the first
cause in section 3. Check 5.1 stays, because it also finds the other causes.
Policy stage 2 keeps the same rule in PAG. Backlog item M4.

## 7. Code changes

| File | Change |
|---|---|
| `mcp/src/vault/security.ts` | `self_call` invariant (step 1). |
| `mcp/src/vault/constants.ts` | Proxy runtime code hash, guard and fallback slots, `UserOperationEvent` topic, sentinel. |
| `mcp/src/vault/chain.ts` (new) | `ChainVerifier`: `identity()`, `head()`, `safeState(safe, owners)`, `deployed(safe)`, `balances(safe, calls)`, `verifyReceipt(receipt)`. |
| `mcp/src/vault/client.ts` | Calls in `prepare`, `commit`, `receipts`, `status`. `deployed` from the chain. |
| `mcp/src/server.ts` | Tool descriptions: `prepare_batch` and `commit` name the checks; `get_receipts` names the `verified` field. |
| `mcp/src/eth-wallet.ts` | Read-only `safe-state <address>` command that runs `ChainVerifier.safeState`. For live checks. |
| Docs | `testing.md`, README, security review (close M4), this file. |

## 8. Tests

Unit (`npm test`, no network), with the local JSON-RPC fixture style of `tests/eth-wallet.test.mjs`:

- 5.1: one test per expected value: a third owner, threshold 1, an extra module,
  a guard, another fallback handler, another singleton, other code.
- 5.2: both mismatch directions; factory data on a deployed Safe.
- 5.3: no log; log from another address; other sender; `success: false`; gas
  values differ; block not in Helios yet (`pending`); not finalized.
- 5.4: native over the balance; ERC-20 over the balance; non-canonical calldata is not counted.
- Common: stale head; Helios down; a client version that is not Helios; one block for all reads.
- Step 1: a call to the Safe itself is denied before the prepare request.
- Coverage stays at or above the current level.

Live (Sepolia through Helios, no funds):

- `eth-wallet safe-state` against the recorded Sepolia Safe (two owners, threshold 2).
- Receipt check against a known EntryPoint 0.7 operation on Sepolia.
- The live vault flow stays blocked until an lnurl2evm testnet3 deployment exists
  (testing level 7).

## 9. Work steps

| Step | Content | Done when |
|---|---|---|
| 0 | Spike with Helios 0.12.1 on Sepolia: `web3_clientVersion` value; `eth_getStorageAt` support; logs in `eth_getTransactionReceipt`; `getModulesPaginated` through `eth_call`; measure the latest and finalized lag; the receipt window; read the SafeProxy runtime code hash from a deployed proxy and compare it with `PROXY_CODE`. | Results recorded in the security review. A method that Helios does not support changes this plan before step 2. |
| 1 | `self_call` invariant | Done (`87a8db4`). |
| 2 | `ChainVerifier` with identity, head, freshness, one-block reads | Unit tests pass. |
| 3 | 5.2 `deployed` and 5.1 Safe state in `prepare` and `commit` | Unit tests pass. |
| 4 | 5.4 balance | Unit tests pass. |
| 5 | 5.3 receipts in `commit` and `get_receipts` | Unit tests pass. |
| 6 | `eth-wallet safe-state`, docs, Compose smoke, live reads | Live reads pass. M4 is closed. |

Status 2026-12-04: steps 0, 2, 3, 5 and 6 are done, without
`VAULT_ALLOW_UNVERIFIED_RPC` and without a comparison with the `deployed` value
of the backend: the chain alone decides. Step 4 (balance) is open.

## 10. Out of scope

- ERC-20 allowances and prices (policy stage 2).
- Pending state and the bundler: Helios has no trusted pending state.
- The Helios checkpoint and its source.

## 11. Open questions

1. Is a 5-minute freshness limit right for Sepolia, or must it come from the step 0 measurement?
2. Can `commit` wait up to about one minute after a deployment (5.2 lag), or must it deny at once?
3. Must `get_receipts` hide unverified receipts, or show them with `verified: false` (proposed)?
