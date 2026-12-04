import { ECDH } from "node:crypto";
import { z } from "zod";
import {
  concat, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress,
  getContractAddress, hashTypedData, keccak256, parseAbi, toHex, zeroAddress,
  type Address, type Hex,
} from "viem";
import { publicKeyToAddress } from "viem/accounts";
import { getUserOperationHash } from "viem/account-abstraction";
import { PROXY_CODE } from "./constants.js";
import { authUrl, VaultError } from "./lnurl.js";

export const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(value => getAddress(value));
export const hex = z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/).transform(value => value as Hex);
export const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
export const challenge = z.string().regex(/^(?:0x)?[0-9a-fA-F]{64}$/);
export const uint = z.union([z.string().regex(/^(?:\d+n?|0x[0-9a-fA-F]+)$/), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)])
  .transform(value => BigInt(typeof value === "string" ? value.replace(/n$/, "") : value))
  .refine(value => value < 2n ** 256n);
export const uint256 = z.string().regex(/^\d+$/).refine(v => BigInt(v) < 2n ** 256n);
export const wireCall = z.object({ to: address, value: uint256, data: hex }).strict();
export type WireCall = z.input<typeof wireCall>;

export const PINNED = {
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  safeModuleSetupAddress: "0x2dd68b007B46fBe91B9A7c3EDa5A7a1063cB5b47",
  safe4337ModuleAddress: "0x75cf11467937ce3F2f357CE24ffc3DBF8fD5c226",
  safeProxyFactoryAddress: "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67",
  safeSingletonAddress: "0x41675C099F32341bf84BFc5382aF534df5C7461a",
  multiSendAddress: "0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526",
  multiSendCallOnlyAddress: "0x9641d764fc13c8B624c04430C7356C1C7C8102e2",
} as const;
const abi = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function enableModules(address[] modules)", "function multiSend(bytes transactions)",
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce)",
  "function executeUserOp(address to, uint256 value, bytes data, uint8 operation)",
  "function executeUserOpWithErrorString(address to, uint256 value, bytes data, uint8 operation)",
]);
const empty = z.array(z.unknown()).max(0).default([]);
const safeSchema = z.object({
  entryPoint: z.object({ address, version: z.literal("0.7") }), version: z.literal("1.4.1"),
  owners: z.array(z.object({ address })).length(2), threshold: uint.refine(v => v === 2n), saltNonce: uint,
  safeModuleSetupAddress: address, safe4337ModuleAddress: address, safeProxyFactoryAddress: address,
  safeSingletonAddress: address, multiSendAddress: address, multiSendCallOnlyAddress: address,
  safeModules: empty, validators: empty, executors: empty, fallbacks: empty, hooks: empty, attesters: empty,
  attestersThreshold: uint.default(0n).refine(v => v === 0n), setupTransactions: empty,
  payment: uint.refine(v => v === 0n), paymentToken: address, paymentReceiver: address,
  validAfter: z.literal(0),
  validUntil: z.number().int().nonnegative().max(2 ** 48 - 1),
});
export type Safe = z.infer<typeof safeSchema>;
export const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const require = (condition: boolean, message: string): void => { if (!condition) throw new VaultError(message); };

function pack(to: Address, value: bigint, data: Hex, operation = 0): Hex {
  return encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [operation, to, value, BigInt((data.length - 2) / 2), data]);
}
function multiSend(transactions: Hex): Hex {
  return encodeFunctionData({ abi, functionName: "multiSend", args: [transactions] });
}
export function initializer(safe: Safe): Hex {
  const modules = encodeFunctionData({ abi, functionName: "enableModules", args: [[PINNED.safe4337ModuleAddress]] });
  return encodeFunctionData({ abi, functionName: "setup", args: [
    safe.owners.map(o => o.address), 2n, PINNED.multiSendAddress,
    multiSend(pack(PINNED.safeModuleSetupAddress, 0n, modules, 1)), PINNED.safe4337ModuleAddress,
    zeroAddress, 0n, zeroAddress,
  ] });
}
export function safeAddress(safe: Safe): Address {
  return getContractAddress({ opcode: "CREATE2", from: PINNED.safeProxyFactoryAddress,
    bytecode: concat([PROXY_CODE, encodeAbiParameters([{ type: "address" }], [PINNED.safeSingletonAddress])]),
    salt: keccak256(concat([keccak256(initializer(safe)), toHex(safe.saltNonce, { size: 32 })])),
  });
}
export function validateSafe(raw: unknown, ownerKey: string, ownerAddress: string, claimed: string): Safe {
  const safe = safeSchema.parse(raw);
  for (const [field, expected] of Object.entries(PINNED)) {
    const actual = field === "entryPoint" ? safe.entryPoint.address : safe[field as Exclude<keyof typeof PINNED, "entryPoint">];
    require(same(actual, expected), `Unpinned Safe contract: ${field}.`);
  }
  require(same(safe.paymentToken, zeroAddress) && same(safe.paymentReceiver, zeroAddress), "Unexpected deployment payment.");
  require(/^(?:0x)?(?:0[23][0-9a-f]{64}|04[0-9a-f]{128})$/i.test(ownerKey), "Invalid owner key.");
  const key = ECDH.convertKey(Buffer.from(ownerKey.replace(/^0x/, ""), "hex"), "secp256k1", undefined, undefined, "uncompressed") as Buffer;
  const owner = publicKeyToAddress(`0x${key.toString("hex")}`);
  require(same(owner, ownerAddress) && safe.owners.some(o => same(o.address, owner)), "Authenticated owner mismatch.");
  require(!same(safe.owners[0]!.address, safe.owners[1]!.address), "Duplicate Safe owners.");
  require(same(safeAddress(safe), claimed), "Safe CREATE2 address mismatch.");
  return safe;
}

export function callDataVariants(calls: readonly WireCall[]): Hex[] {
  const parsed = calls.map(call => wireCall.parse(call));
  require(parsed.length > 0 && parsed.length <= 20, "Expected 1–20 calls.");
  const variants: Hex[] = [];
  for (const functionName of ["executeUserOp", "executeUserOpWithErrorString"] as const) {
    if (parsed.length === 1) {
      const call = parsed[0]!;
      variants.push(encodeFunctionData({ abi, functionName, args: [call.to, BigInt(call.value), call.data, 0] }));
    }
    for (const wrapper of [PINNED.multiSendAddress, PINNED.multiSendCallOnlyAddress]) {
      variants.push(encodeFunctionData({ abi, functionName, args: [wrapper, 0n,
        multiSend(concat(parsed.map(call => pack(call.to, BigInt(call.value), call.data)))), 1] }));
    }
  }
  return variants;
}
export function refuseSelfCall(calls: readonly WireCall[], safe: string): void {
  require(!calls.some(call => same(call.to, safe)), "A call to the Safe itself is refused (self_call).");
}
const operationSchema = z.object({
  sender: address, nonce: uint, callData: hex, signature: hex,
  factory: address.nullish(), factoryData: hex.nullish(),
  callGasLimit: uint, verificationGasLimit: uint, preVerificationGas: uint,
  maxFeePerGas: uint, maxPriorityFeePerGas: uint, paymaster: address,
  paymasterData: hex, paymasterVerificationGasLimit: uint, paymasterPostOpGasLimit: uint,
});
export type Operation = z.infer<typeof operationSchema>;
export const GAS_CAPS = {
  callGasLimit: 5_000_000n, verificationGasLimit: 5_000_000n, preVerificationGas: 600_000n,
  maxFeePerGas: 50_000_000_000n, maxPriorityFeePerGas: 10_000_000_000n,
  paymasterVerificationGasLimit: 500_000n, paymasterPostOpGasLimit: 500_000n,
};
const safeOpTypes = { SafeOp: [
  { type: "address", name: "safe" }, { type: "uint256", name: "nonce" },
  { type: "bytes", name: "initCode" }, { type: "bytes", name: "callData" },
  { type: "uint128", name: "verificationGasLimit" }, { type: "uint128", name: "callGasLimit" },
  { type: "uint256", name: "preVerificationGas" }, { type: "uint128", name: "maxPriorityFeePerGas" },
  { type: "uint128", name: "maxFeePerGas" }, { type: "bytes", name: "paymasterAndData" },
  { type: "uint48", name: "validAfter" }, { type: "uint48", name: "validUntil" },
  { type: "address", name: "entryPoint" },
] } as const;
export function operationHashes(op: Operation, safe: Safe) {
  const initCode = op.factory ? concat([op.factory, op.factoryData!]) : "0x";
  const paymasterAndData = concat([op.paymaster, toHex(op.paymasterVerificationGasLimit, { size: 16 }),
    toHex(op.paymasterPostOpGasLimit, { size: 16 }), op.paymasterData]);
  const k1 = hashTypedData({ domain: { chainId: 11155111, verifyingContract: PINNED.safe4337ModuleAddress },
    types: safeOpTypes, primaryType: "SafeOp", message: { ...op, safe: op.sender, initCode, paymasterAndData,
      validAfter: safe.validAfter, validUntil: safe.validUntil, entryPoint: PINNED.entryPoint } });
  const userOpHash = getUserOperationHash({ chainId: 11155111, entryPointAddress: PINNED.entryPoint,
    entryPointVersion: "0.7", userOperation: { ...op, ...(op.factory ? { factory: op.factory, factoryData: op.factoryData! } : { factory: undefined, factoryData: undefined }) } });
  return { k1, userOpHash };
}
export const prepareSchema = z.object({
  accAbstOpK1: challenge, userOp: operationSchema, userOpHash: hash,
  feeInvoiceLn: z.string().min(1).max(16384), serviceFeeMsat: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  signAccAbstOpK1Lnurl: z.string().max(4096), authToken: z.string().min(1).max(16384),
});
export type Prepared = z.infer<typeof prepareSchema>;
export function validatePrepared(response: Prepared, safe: Safe, claimedSafe: string, calls: readonly WireCall[], base: string): void {
  const op = response.userOp;
  refuseSelfCall(calls, claimedSafe);
  require(same(op.sender, claimedSafe), "Operation sender mismatch.");
  for (const field of Object.keys(GAS_CAPS) as (keyof typeof GAS_CAPS)[]) {
    require(op[field] <= GAS_CAPS[field], `Gas ceiling exceeded: ${field}.`);
  }
  require(op.maxPriorityFeePerGas <= op.maxFeePerGas && !same(op.paymaster, zeroAddress) && !same(op.paymaster, op.sender), "Invalid fee or paymaster.");
  require(op.signature.toLowerCase().startsWith(concat([toHex(safe.validAfter, { size: 6 }), toHex(safe.validUntil, { size: 6 })])), "Operation validity prefix mismatch.");
  require(callDataVariants(calls).some(data => same(data, op.callData)), "Operation calldata mismatch.");
  if (op.factory) {
    const expected = encodeFunctionData({ abi, functionName: "createProxyWithNonce",
      args: [PINNED.safeSingletonAddress, initializer(safe), safe.saltNonce] });
    require(same(op.factory, PINNED.safeProxyFactoryAddress) && same(op.factoryData ?? "", expected), "Operation factory mismatch.");
  } else require(!op.factoryData || op.factoryData === "0x", "Unexpected factory data.");
  const hashes = operationHashes(op, safe);
  require(same(hashes.k1.slice(2), response.accAbstOpK1.replace(/^0x/, "")) && same(hashes.userOpHash, response.userOpHash), "Operation hash mismatch.");
  authUrl(response.signAccAbstOpK1Lnurl, { base, k1: hashes.k1, action: "auth" });
}
