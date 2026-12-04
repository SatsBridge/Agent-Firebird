import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createPublicClient, http, keccak256, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { ChainVerifier } from "./vault/chain.js";
import { address, hash } from "./vault/security.js";
import { serviceUrl, VaultError } from "./vault/lnurl.js";

export class WalletError extends Error {}
const usage = "Usage: eth-wallet [status | vault ADDRESS | safe-state ADDRESS | send ADDRESS WEI | receipt HASH]";
const abi = parseAbi(["function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)"]);

export async function runWallet(args: string[], keyFile: string, rpcUrl: string,
  emit: (result: unknown) => void = result => console.log(JSON.stringify(result))): Promise<unknown> {
  const [command = "status", target, amount] = args;
  // Validate the entire command before opening a key file or contacting an RPC.
  if ((command === "status" && args.length > 1)
    || ((command === "vault" || command === "safe-state") && args.length !== 2)
    || (command === "receipt" && args.length !== 2)
    || (command === "send" && args.length !== 3)
    || !["status", "vault", "safe-state", "send", "receipt"].includes(command)) throw new WalletError(usage);
  const to = ["vault", "safe-state", "send"].includes(command) ? address.parse(target) : undefined;
  const transactionHash = command === "receipt" ? hash.parse(target) as Hex : undefined;
  let value = 0n;
  if (command === "send") {
    if (!amount || !/^\d+$/.test(amount) || (value = BigInt(amount)) <= 0n || value >= 2n ** 256n) throw new WalletError("Amount must be positive decimal wei below 2^256.");
  }
  serviceUrl(rpcUrl);
  if (command === "safe-state") {
    // The check that the vault runs before it signs, without a login to compare the owners with.
    const { block, deployed, owners, mismatch } = await new ChainVerifier(rpcUrl).safeState(to!);
    return { address: to, block: block.toString(), deployed, safeState: mismatch ? `mismatch: ${mismatch}` : "ok", owners };
  }
  const transport = http(rpcUrl, { timeout: 15_000, retryCount: 0 });
  const publicClient = createPublicClient({ chain: sepolia, transport });
  if (await publicClient.getChainId() !== sepolia.id) throw new WalletError("Ethereum test wallet requires Sepolia (11155111).");
  if (command === "vault") {
    const [code, balance] = await Promise.all([
      publicClient.getCode({ address: to!, blockTag: "finalized" }), publicClient.getBalance({ address: to!, blockTag: "finalized" }),
    ]);
    if (!code || code === "0x") return { address: to, deployed: false, balanceWei: balance.toString() };
    const [owners, threshold] = await Promise.all([
      publicClient.readContract({ address: to!, abi, functionName: "getOwners", blockTag: "finalized" }),
      publicClient.readContract({ address: to!, abi, functionName: "getThreshold", blockTag: "finalized" }),
    ]);
    return { address: to, deployed: true, balanceWei: balance.toString(), owners, threshold: threshold.toString() };
  }
  if (command === "receipt") {
    const [receipt, finalized] = await Promise.all([
      publicClient.getTransactionReceipt({ hash: transactionHash! }), publicClient.getBlock({ blockTag: "finalized" }),
    ]);
    if (receipt.status !== "success") throw new WalletError("Ethereum transaction reverted.");
    return { transactionHash, status: receipt.status, blockNumber: receipt.blockNumber.toString(),
      finalized: receipt.blockNumber <= finalized.number, from: receipt.from, to: receipt.to, gasUsed: receipt.gasUsed.toString() };
  }
  const raw = (await readFile(keyFile, "utf8")).trim().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/i.test(raw)) throw new WalletError("Invalid Ethereum wallet key file.");
  let account;
  try { account = privateKeyToAccount(`0x${raw}`); } catch { throw new WalletError("Invalid Ethereum wallet key file."); }
  if (command === "status") return { address: account.address, chainId: sepolia.id,
    balanceWei: (await publicClient.getBalance({ address: account.address, blockTag: "finalized" })).toString() };
  // Fill standard fields locally; Helios does not implement eth_fillTransaction.
  const [nonce, gas, fees] = await Promise.all([
    publicClient.getTransactionCount({ address: account.address, blockTag: "latest" }),
    publicClient.estimateGas({ account: account.address, prepare: false, to: to!, value, blockTag: "finalized" }),
    publicClient.estimateFeesPerGas({ type: "eip1559" }),
  ]);
  const serializedTransaction = await account.signTransaction({
    type: "eip1559", chainId: sepolia.id, nonce, gas, to: to!, value, ...fees,
  });
  const expectedHash = keccak256(serializedTransaction);
  // Print before broadcasting so a lost response can be reconciled without a second send.
  emit({ status: "submitting", transactionHash: expectedHash, from: account.address, to, valueWei: value.toString() });
  try {
    const sent = await publicClient.sendRawTransaction({ serializedTransaction });
    if (sent.toLowerCase() !== expectedHash) throw new Error("hash mismatch");
    return { status: "submitted", transactionHash: expectedHash };
  } catch { throw new WalletError("Broadcast outcome unknown. Check the printed transaction hash with receipt before sending again."); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runWallet(process.argv.slice(2), "/run/secrets/eth_wallet_key", process.env.EVM_RPC_URL || "http://helios:8545");
    console.log(JSON.stringify(result));
  } catch (error) {
    // RPC errors can echo URLs, signed transactions or provider credentials.
    console.error(error instanceof WalletError || error instanceof VaultError ? error.message : "Ethereum wallet request failed. Check input, key secret, Sepolia funding and Helios; reconcile any printed transaction hash before retrying.");
    process.exitCode = 1;
  }
}
