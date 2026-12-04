// The operator token registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { getAddress } from "viem";
import { loadTokens, tokensPath } from "../dist/tokens.js";

const A = getAddress(`0x${"ab".repeat(20)}`);
const B = getAddress(`0x${"cd".repeat(20)}`);
const entry = (address = A, symbol = "USDC", decimals = 6) => `  - {address: "${address}", symbol: "${symbol}", decimals: ${decimals}}`;
const file = (...entries) => `version: 1\nchain_id: 11155111\ntokens:\n${entries.join("\n")}\n`;

async function load(t, text) {
  const dir = await mkdtemp(`${tmpdir()}/firebird-tokens-`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(`${dir}/tokens.yaml`, text);
  return loadTokens(`${dir}/tokens.yaml`);
}

test("a valid registry is read", async t => {
  assert.deepEqual(await load(t, file(entry(), entry(B, "W.E-TH", 77))),
    [{ address: A, symbol: "USDC", decimals: 6 }, { address: B, symbol: "W.E-TH", decimals: 77 }]);
  assert.deepEqual(await load(t, "version: 1\nchain_id: 11155111\ntokens: []\n"), []);
});

const many = count => Array.from({ length: count }, (_, i) => entry(getAddress(`0x${(i + 1).toString(16).padStart(40, "0")}`), `T${i}`));

test("32 tokens are the most", async t => {
  assert.equal((await load(t, file(...many(32)))).length, 32);
  assert.equal(await load(t, file(...many(33))), undefined);
});

for (const [name, text] of [
  ["another version", file(entry()).replace("version: 1", "version: 2")],
  ["another chain", file(entry()).replace("11155111", "1")],
  ["an unknown field", `${file(entry())}extra: 1\n`],
  ["an unknown token field", file(`  - {address: "${A}", symbol: X, decimals: 6, name: x}`)],
  ["an address without checksum", file(entry(A.toLowerCase()))],
  ["a short address", file(entry("0x12"))],
  ["the zero address", file(entry(`0x${"00".repeat(20)}`))],
  ["a repeated address", file(entry(A, "ONE"), entry(A, "TWO"))],
  ["a repeated symbol in another case", file(entry(A, "usdc"), entry(B, "USDC"))],
  ["the symbol of the native coin", file(entry(A, "Eth"))],
  ["a symbol with a space", file(entry(A, "US DC"))],
  ["a long symbol", file(entry(A, "ABCDEFGHIJKLM"))],
  ["negative decimals", file(entry(A, "X", -1))],
  ["decimals above 77", file(entry(A, "X", 78))],
  ["a fraction of decimals", file(entry(A, "X", 1.5))],
  ["broken YAML", "{ not yaml"],
]) {
  test(`${name} makes the whole registry unreadable`, async t => assert.equal(await load(t, text), undefined));
}

test("a missing file is unreadable", async () => assert.equal(await loadTokens("/nonexistent/tokens.yaml"), undefined));

test("the shipped registry is valid, mounted by Compose and found by default", async () => {
  const shipped = new URL("../tokens.yaml", import.meta.url);
  assert.deepEqual((await loadTokens(fileURLToPath(shipped))).map(token => [token.symbol, token.decimals]), [["USDC", 6], ["WETH", 18]]);
  assert.ok((await readFile(shipped, "utf8")).length);
  assert.equal(tokensPath({}), "/etc/firebird/tokens.yaml");
  assert.equal(tokensPath({ TOKENS_CONFIG: "/x" }), "/x");
});
