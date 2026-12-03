import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { authUrl, ownUrl, serviceUrl } from "../dist/vault/lnurl.js";
import { prepareSchema, validateSafe, safeAddress as deriveSafe, validatePrepared, operationHashes, callDataVariants, uint, wireCall } from "../dist/vault/security.js";
import { rawSafe, ownerKey, ownerAddress, safeAddress, encodeLnurl, prepared, calls } from "./fixtures/vault.mjs";

const base = "https://vault.example";
const safe = validateSafe(rawSafe, ownerKey, ownerAddress, safeAddress);
const validLnurl = encodeLnurl(`${base}/login?tag=login&k1=${"ab".repeat(32)}&action=auth`);
test("LNURL accepts upper/lower case and lightning prefix without accepting mixed case", () => {
  for (const lnurl of [validLnurl, validLnurl.toUpperCase(), `lightning:${validLnurl}`]) assert.equal(authUrl(lnurl).origin, base);
  assert.throws(() => authUrl(validLnurl.slice(0, 6).toUpperCase() + validLnurl.slice(6)));
});
for (const suffix of [
  "tag=login&k1=ff", `tag=withdrawRequest&k1=${"ab".repeat(32)}`,
  `tag=login&k1=${"ab".repeat(32)}&k1=${"ab".repeat(32)}`,
  `tag=login&k1=${"ab".repeat(32)}&action=auth&action=auth`,
  `tag=login&tag=login&k1=${"ab".repeat(32)}`, `tag=login&k1=${"ab".repeat(32)}&sig=forged`,
  `tag=login&k1=${"ab".repeat(32)}&key=forged`, `tag=login&k1=${"ab".repeat(32)}&action=pay`,
]) test(`LNURL rejects ambiguous challenge ${suffix.slice(0, 35)}`, () => assert.throws(() => authUrl(encodeLnurl(`${base}/?${suffix}`))));
test("callback validation binds scheme and origin and rejects automatic operation extras", () => {
  assert.throws(() => authUrl(validLnurl, { base: "https://other.example", k1: "ab".repeat(32), action: "auth" }));
  assert.throws(() => authUrl(validLnurl, { base, k1: "ac".repeat(32), action: "auth" }));
  assert.throws(() => authUrl(validLnurl, { base, k1: "ab".repeat(32), action: "register" }));
  assert.throws(() => authUrl(encodeLnurl(`${base}/login?tag=login&k1=${"ab".repeat(32)}&action=auth&_ext_sb_calls=[]`), { base, k1: "ab".repeat(32), action: "auth" }));
  for (const url of ["ftp://vault.example", "http://vault.example", "https://user:pass@vault.example", "https://vault.example/#fragment"]) assert.throws(() => serviceUrl(url));
  for (const url of ["http://127.0.0.1", "http://[::1]", "http://helios", base]) assert.ok(serviceUrl(url));
  assert.throws(() => ownUrl("http://localhost:8443/callback", "https://localhost:8443"));
  assert.throws(() => authUrl("not-lnurl"));
});
test("CREATE2 matches the recorded Safe address and owner key", () => assert.equal(deriveSafe(safe), safeAddress));
for (const patch of [
  { threshold: "1" }, { owners: [rawSafe.owners[0], rawSafe.owners[0]] },
  { safeModules: [ownerAddress] }, { payment: "1" }, { paymentToken: ownerAddress },
  { paymentReceiver: ownerAddress }, { safe4337ModuleAddress: ownerAddress },
  { entryPoint: { version: "0.7", address: ownerAddress } }, { saltNonce: "-1" },
  { attestersThreshold: 1 }, { setupTransactions: [{}] },
]) test(`Safe rejects configuration ${Object.keys(patch)}`, () => {
  assert.throws(() => validateSafe({ ...rawSafe, ...patch }, ownerKey, ownerAddress, safeAddress));
});
test("Safe refuses forged identity, wrong owner/address and unsafe integers", () => {
  assert.throws(() => validateSafe(rawSafe, "00", ownerAddress, safeAddress));
  assert.throws(() => validateSafe(rawSafe, ownerKey, rawSafe.owners[0].address, safeAddress));
  assert.throws(() => validateSafe(rawSafe, ownerKey, ownerAddress, ownerAddress));
  assert.throws(() => uint.parse(Number.MAX_SAFE_INTEGER + 1));
  assert.throws(() => uint.parse("-1"));
  assert.throws(() => uint.parse((2n ** 256n).toString()));
  assert.throws(() => wireCall.parse({ ...calls[0], data: "0x1" }));
});
test("both SafeOp and EntryPoint hashes match the independent live Sepolia fixture", async () => {
  const live = JSON.parse(await readFile(new URL("./fixtures/prepare-deploy-live.json", import.meta.url)));
  const parsed = prepareSchema.parse(live);
  const hashes = operationHashes(parsed.userOp, safe);
  assert.equal(hashes.k1.slice(2), live.accAbstOpK1);
  assert.equal(hashes.userOpHash, live.userOpHash);
});
test("all allowed call encodings verify; arbitrary wrappers, values and selectors fail", () => {
  for (const batchCalls of [calls, [...calls, { to: ownerAddress, value: "123", data: "0xabcdef" }]]) {
    for (const callData of callDataVariants(batchCalls)) {
      const response = prepareSchema.parse(prepared(base, batchCalls, { callData }));
      validatePrepared(response, safe, safeAddress, batchCalls, base);
    }
  }
  assert.throws(() => callDataVariants([]));
  const response = prepareSchema.parse(prepared(base, calls));
  assert.throws(() => validatePrepared(response, safe, safeAddress, [{ ...calls[0], value: "1" }], base));
  assert.throws(() => validatePrepared({ ...response, accAbstOpK1: "ff".repeat(32) }, safe, safeAddress, calls, base));
  assert.throws(() => validatePrepared({ ...response, userOpHash: `0x${"ff".repeat(32)}` }, safe, safeAddress, calls, base));
});
for (const patch of [
  { sender: ownerAddress }, { callData: "0x1234" }, { maxFeePerGas: "50000000001" },
  { maxPriorityFeePerGas: "1500000001" }, { paymaster: "0x0000000000000000000000000000000000000000" },
  { factory: ownerAddress, factoryData: "0x" }, { factoryData: "0x1234" },
]) test(`operation rejects ${Object.keys(patch)}`, () => {
  const response = prepareSchema.parse(prepared(base, calls, patch));
  assert.throws(() => validatePrepared(response, safe, safeAddress, calls, base));
});
for (const to of [safeAddress, safeAddress.toLowerCase()]) test(`operation rejects a call to the Safe itself as ${to}`, () => {
  const batchCalls = [...calls, { to, value: "0", data: "0xe318b52b" }];
  const response = prepareSchema.parse(prepared(base, batchCalls));
  assert.throws(() => validatePrepared(response, safe, safeAddress, batchCalls, base), /self_call/);
});
const login = extras => authUrl(encodeLnurl(`${base}/login?tag=login&k1=${"ab".repeat(32)}&action=register${extras}`), { base, k1: "ab".repeat(32), action: "register" });
for (const extras of ["", "&_ext_sb_prepare=no", "&_ext_sb_prepare=no&_ext_sb_type=userOp"]) test(`login accepts backend extras ${extras}`, () => assert.ok(login(extras)));
for (const extras of [
  "&_ext_sb_prepare=yes", "&_ext_sb_type=custom", "&_ext_sb_calls=[]", "&_ext_sb_gas=1",
  "&_ext_sb_prepare=no&_ext_sb_prepare=no", "&_ext_sb_type=userOp&_ext_sb_type=userOp",
]) test(`login refuses backend extras ${extras}`, () => assert.throws(() => login(extras)));
test("operation signing refuses the login extras", () => {
  assert.throws(() => authUrl(encodeLnurl(`${base}/commit?tag=login&k1=${"ab".repeat(32)}&action=auth&_ext_sb_prepare=no`), { base, k1: "ab".repeat(32), action: "auth" }));
});
