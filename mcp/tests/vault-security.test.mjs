import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { encodeFunctionData, parseAbi, zeroAddress, concat } from "viem";
import { authUrl, ownUrl, serviceUrl } from "../dist/vault/lnurl.js";
import { prepareSchema, validateSafe, safeAddress as deriveSafe, validatePrepared, operationHashes, callDataVariants, uint, wireCall, initializer, PINNED, GAS_CAPS } from "../dist/vault/security.js";
import { rawSafe, ownerKey, ownerAddress, safeAddress, encodeLnurl, loginLnurl, sessionK1, prepared, calls } from "./fixtures/vault.mjs";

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

const verify = response => validatePrepared(response, safe, safeAddress, calls, base);
const operation = patch => prepareSchema.parse(prepared(base, calls, patch));
for (const field of Object.keys(GAS_CAPS)) test(`operation bounds and requires ${field}`, () => {
  const atCap = { maxFeePerGas: String(GAS_CAPS.maxFeePerGas) };
  assert.doesNotThrow(() => verify(operation({ ...atCap, [field]: String(GAS_CAPS[field]) })));
  assert.throws(() => verify(operation({ ...atCap, [field]: String(GAS_CAPS[field] + 1n) })), new RegExp(`Gas ceiling exceeded: ${field}`));
  const raw = prepared(base, calls);
  delete raw.userOp[field];
  assert.throws(() => prepareSchema.parse(raw));
});
for (const paymaster of [undefined, null, "", "0x"]) test(`operation requires a paymaster address, not ${JSON.stringify(paymaster)}`, () => {
  const raw = prepared(base, calls);
  raw.userOp.paymaster = paymaster;
  assert.throws(() => prepareSchema.parse(raw));
});
test("operation refuses the zero paymaster", () => assert.throws(() => verify(operation({ paymaster: zeroAddress })), /paymaster/));

const factoryAbi = parseAbi(["function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce)"]);
const deployData = saltNonce => encodeFunctionData({ abi: factoryAbi, functionName: "createProxyWithNonce",
  args: [PINNED.safeSingletonAddress, initializer(safe), saltNonce] });
test("operation accepts only the exact deployment of this Safe", () => {
  const deploy = { factory: PINNED.safeProxyFactoryAddress, factoryData: deployData(safe.saltNonce) };
  assert.doesNotThrow(() => verify(operation(deploy)));
  assert.throws(() => verify(operation({ ...deploy, factory: ownerAddress })), /factory mismatch/);
  assert.throws(() => verify(operation({ ...deploy, factoryData: deployData(safe.saltNonce + 1n) })), /factory mismatch/);
  const missing = operation(deploy);
  delete missing.userOp.factoryData;
  assert.throws(() => verify(missing), /factory mismatch/);
});
test("operation refuses a signature prefix with another validity", () => {
  assert.throws(() => verify(operation({ signature: `0x${"000000000000"}${"000000000001"}` })), /validity prefix/);
});

const execAbi = parseAbi([
  "function executeUserOp(address to, uint256 value, bytes data, uint8 operation)", "function multiSend(bytes transactions)",
]);
const execute = (to, data, kind) => encodeFunctionData({ abi: execAbi, functionName: "executeUserOp", args: [to, 0n, data, kind] });
const batched = kind => encodeFunctionData({ abi: execAbi, functionName: "multiSend", args: [concat([
  `0x0${kind}`, calls[0].to, `0x${"00".repeat(32)}`, `0x${"00".repeat(32)}`,
])] });
test("operation refuses altered calldata", () => {
  assert.doesNotThrow(() => verify(operation({ callData: execute(PINNED.multiSendAddress, batched(0), 1) })));
  for (const callData of [
    execute(PINNED.multiSendAddress, batched(1), 1),
    execute(ownerAddress, batched(0), 1),
    `${callDataVariants(calls)[0]}00`,
    callDataVariants([...calls, { to: ownerAddress, value: "0", data: "0x" }])[2],
  ]) assert.throws(() => verify(operation({ callData })), /calldata mismatch/);
});

test("operation LNURL is bound to the local hash and the backend origin", () => {
  const response = operation({});
  const k1 = response.accAbstOpK1;
  const good = `${base}/commit?tag=login&k1=${k1}&action=auth`;
  const sign = url => verify({ ...response, signAccAbstOpK1Lnurl: encodeLnurl(url) });
  assert.doesNotThrow(() => sign(good));
  for (const url of [
    good.replace(k1, "ee".repeat(32)), `${good}&k%31=${"ee".repeat(32)}`, `${good}&sig=forged`, `${good}&key=forged`,
    good.replace("vault.example", "other.example"), good.replace("https:", "http:"), good.replace("https:", "ftp:"),
    `${good}#fragment`, good.replace("https://", "https://user@"),
  ]) assert.throws(() => sign(url), /LNURL-auth rejected/, url);
});

for (const field of Object.keys(PINNED)) test(`Safe pins ${field}`, () => {
  const patch = field === "entryPoint" ? { entryPoint: { version: "0.7", address: ownerAddress } } : { [field]: ownerAddress };
  assert.throws(() => validateSafe({ ...rawSafe, ...patch }, ownerKey, ownerAddress, safeAddress), new RegExp(`Unpinned Safe contract: ${field}`));
});
for (const field of ["validators", "executors", "fallbacks", "hooks", "attesters"]) test(`Safe refuses ${field}`, () => {
  assert.throws(() => validateSafe({ ...rawSafe, [field]: [ownerAddress] }, ownerKey, ownerAddress, safeAddress), new RegExp(field));
});
test("Safe refuses three owners", () => {
  const owners = [...rawSafe.owners, { address: PINNED.multiSendAddress }];
  assert.throws(() => validateSafe({ ...rawSafe, owners }, ownerKey, ownerAddress, safeAddress), /owners/);
});
test("recorded live LNURL and the backend login form pass", async () => {
  const live = JSON.parse(await readFile(new URL("./fixtures/prepare-deploy-live.json", import.meta.url)));
  for (const lnurl of [live.lnurl, live.signAccAbstOpK1Lnurl]) {
    const origin = authUrl(lnurl).origin;
    assert.ok(authUrl(lnurl, { base: origin, k1: live.accAbstOpK1, action: "auth" }));
  }
  assert.ok(authUrl(loginLnurl(base), { base, k1: sessionK1, action: "register" }));
});

for (const [name, mangle] of [
  ["tab in a name", url => url.replace("k1=", "k\t1=")],
  ["newline", url => url.replace("k1=", "k1=\n")],
  ["backslash", url => url.replace("/commit?", "/commit\\@evil.example/?")],
  ["space", url => `${url} `],
  ["non-ASCII", url => url.replace("/commit", "/comm\u00edt")],
  ["DEL", url => url.replace("/commit", "/commit\x7f")],
  ["byte order mark", url => `\ufeff${url}`],
]) test(`LNURL refuses a decoded URL with a ${name}`, () => {
  const response = operation({});
  const url = mangle(`${base}/commit?tag=login&k1=${response.accAbstOpK1}&action=auth`);
  assert.throws(() => authUrl(encodeLnurl(url)), /LNURL-auth rejected/);
  assert.throws(() => verify({ ...response, signAccAbstOpK1Lnurl: encodeLnurl(url) }), /LNURL-auth rejected/);
});
test("Safe refuses a delayed validity start", () => {
  assert.throws(() => validateSafe({ ...rawSafe, validAfter: 1 }, ownerKey, ownerAddress, safeAddress), /validAfter/);
});
test("operation refuses the Safe as its own paymaster", () => {
  for (const paymaster of [safeAddress, safeAddress.toLowerCase()]) {
    assert.throws(() => verify(operation({ paymaster })), /paymaster/);
  }
});
