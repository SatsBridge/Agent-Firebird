// Fork against stock phoenixd. Run by scripts/compare-phoenixd.sh inside the
// mcp image (for bech32 and viem), on the network of compose.yml.
//
//   node compare.mjs stock    records what stock phoenixd answers
//   node compare.mjs fork     the fork without a policy: same answers
//   node compare.mjs policy   the fork with the policy that `fork` writes
//
// The three wallets have one seed, so only one runs at a time.
// The vault is the lnurl2evm instance VAULT_BASE (testnet3 invoices, Sepolia).
// A login there is a `register` with a new k1: it signs nothing that moves
// funds. Results go to /out/<phase>.json; the exit code is the number of
// failed checks.
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const require = createRequire("/app/");
const { bech32 } = require("bech32");
const { getAddress } = require("viem");

const VAULT_BASE = process.env.VAULT_BASE ?? "https://mcp.satsbridge.com/api/v1/vault/sepolia";
const VAULT_HOST = new URL(VAULT_BASE).host;
const NODES = { stock: "http://stock:9740", fork: "http://fork:9740", policy: "http://policy:9740" };
const auth = "Basic " + Buffer.from(":" + readFileSync("/run/secrets/compare_password", "utf8").trim()).toString("base64");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : "  " + JSON.stringify(detail)}`);
}

async function api(node, method, path, form) {
  const init = { method, headers: { authorization: auth }, signal: AbortSignal.timeout(90_000) };
  if (form !== undefined) {
    if (typeof form === "string") {
      init.body = form;
      init.headers["content-type"] = "application/json";
    } else {
      init.body = new URLSearchParams(form);
    }
  }
  const response = await fetch(NODES[node] + path, init);
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, text, json };
}

const lnurl = url => bech32.encode("lnurl", bech32.toWords(Buffer.from(url)), 2048).toUpperCase();
const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();
const loginK1 = (host, pre) => {
  const tag = sha256(Buffer.from("LNURL-AA/login/v1"));
  return sha256(tag, tag, sha256(Buffer.from(host)), pre).toString("hex");
};
const keys = value => value && typeof value === "object"
  ? Object.keys(value).sort().map(key => `${key}:${Array.isArray(value[key]) ? "[]" : typeof value[key]}`) : [typeof value];

/** Opens a vault session and returns the init event and a reader of later events. */
async function vaultSession() {
  const controller = new AbortController();
  // prepare=no: login only, as the MCP does. Without it the vault asks for a
  // second signature.
  const response = await fetch(`${VAULT_BASE}?prepare=no`, { signal: controller.signal, headers: { accept: "text/event-stream" } });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const events = [];
  const waiters = [];
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
          if (!data) continue;
          try {
            events.push(JSON.parse(data));
            waiters.splice(0).forEach(wake => wake());
          } catch { /* not JSON */ }
        }
      }
    } catch { /* aborted */ }
  })();
  const next = async (type, ms) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const event = events.find(e => e.type === type);
      if (event) return event;
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      await new Promise(resolve => { waiters.push(resolve); setTimeout(resolve, left); });
    }
  };
  const init = await next("init", 20_000);
  return { init, next, events, close: () => controller.abort() };
}

/** Signs a new vault login with the node; returns the HTTP answer and the vault events. */
async function vaultLogin(node, waitMs) {
  const session = await vaultSession();
  try {
    const answer = await api(node, "POST", "/lnurlauth", { lnurl: session.init.signSessionK1Lnurl });
    const owner = await session.next("prepareLogin", waitMs);
    const logined = await session.next("logined", waitMs);
    return { answer, init: session.init, owner, logined, events: session.events.map(e => e.type) };
  } finally {
    session.close();
  }
}

const READ_PATHS = ["/getinfo", "/getbalance", "/listchannels", "/payments/incoming?all=true", "/payments/outgoing?all=true", "/getoffer", "/getlnaddress"];
const OTHER_HOST = `https://unlisted.invalid/login?tag=login&k1=${"ab".repeat(32)}&action=login`;

/** What one node answers. The stock and fork phases record the same items. */
async function observe(node, stockInvoice) {
  const info = (await api(node, "GET", "/getinfo")).json;
  const shapes = {};
  for (const path of READ_PATHS) {
    const r = await api(node, "GET", path);
    shapes[path] = { status: r.status, keys: keys(r.json) };
  }
  const invoice = (await api(node, "POST", "/createinvoice", { amountSat: "1000", description: "firebird compare" })).json;
  const decoded = (await api(node, "POST", "/decodeinvoice", { invoice: stockInvoice ?? invoice.serialized })).text;
  const login = await vaultLogin(node, 60_000);
  check(`${node}: vault login signed`, login.answer.status === 200 && login.answer.text.includes("authentication success"), login.answer.text);
  check(`${node}: vault confirmed the login`, login.logined?.accAbstAddress, login.logined?.accAbstAddress);
  const safeop = await api(node, "POST", "/lnurlauth/safeop", "{}");
  const other = await api(node, "POST", "/lnurlauth", { lnurl: lnurl(OTHER_HOST) });
  return {
    nodeId: info?.nodeId, version: info?.version, shapes,
    invoice: invoice?.serialized, invoiceKeys: keys(invoice), decoded,
    safe: login.logined?.accAbstAddress, safeParams: login.logined?.accAbstParams,
    // counterpartyAddress is this wallet's owner address (the vault's
    // counterparty); the service owner is the other Safe owner.
    walletOwner: login.owner?.counterpartyAddress,
    serviceOwner: login.logined?.accAbstParams?.owners
      ?.map(o => getAddress(o.address)).find(a => a !== getAddress(login.owner?.counterpartyAddress ?? "0x" + "0".repeat(40))),
    events: login.events,
    safeop: { status: safeop.status, text: safeop.text },
    otherHost: { status: other.status, text: other.text },
  };
}

async function stock() {
  const s = await observe("stock");
  check("stock: version 0.9.3", /^0\.9\.3/.test(s.version ?? ""), s.version);
  check("stock: POST /lnurlauth/safeop is 404", s.safeop.status === 404, s.safeop.status);
  return s;
}

async function fork(s) {
  const f = await observe("fork", s.invoice);
  check("fork: same nodeId as stock (seed and key derivation unchanged)", s.nodeId && f.nodeId === s.nodeId, f.nodeId);
  // The fork branch has the upstream commit "Back to SNAPSHOT" after v0.9.3
  // (gradle.properties only), so the version is 0.9.4-SNAPSHOT-<fork commit>.
  check("fork: version has the fork commit", new RegExp(`-${process.env.FORK_COMMIT ?? "41596e0"}$`).test(f.version ?? ""), f.version);
  for (const path of READ_PATHS) {
    check(`fork: GET ${path} same status and fields as stock`, JSON.stringify(f.shapes[path]) === JSON.stringify(s.shapes[path]), f.shapes[path].status);
  }
  check("fork: createinvoice same fields as stock", JSON.stringify(f.invoiceKeys) === JSON.stringify(s.invoiceKeys));
  check("fork: decodeinvoice of the stock invoice gives the same answer", f.decoded === s.decoded);
  check("fork: vault gives the same Safe as for stock (same LNURL-auth key)", s.safe && f.safe === s.safe, f.safe);
  check("fork: same owner address as stock", s.walletOwner && f.walletOwner === s.walletOwner, f.walletOwner);
  check("fork without policy: POST /lnurlauth/safeop is 400 'not enabled'", f.safeop.status === 400 && f.safeop.text.includes("not enabled"), f.safeop.text);
  check("fork: LNURL-auth for another host gives the same answer as stock",
    JSON.stringify(f.otherHost) === JSON.stringify(s.otherHost), f.otherHost.text);
  writeFileSync("/out/lnurl-aa-policy.json", policyFile(s.serviceOwner));
  return { nodeId: f.nodeId, version: f.version, safe: f.safe, events: f.events };
}

/** The policy of the `policy` service: the vault host with the vault's service owner. */
function policyFile(serviceOwner) {
  const contracts = {
    entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    safeSingleton: "0x41675C099F32341bf84BFc5382aF534df5C7461a",
    safeProxyFactory: "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67",
    safeModuleSetup: "0x2dd68b007B46fBe91B9A7c3EDa5A7a1063cB5b47",
    safe4337Module: "0x75cf11467937ce3F2f357CE24ffc3DBF8fD5c226",
    multiSend: "0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526",
    multiSendCallOnly: "0x9641d764fc13c8B624c04430C7356C1C7C8102e2",
  };
  return JSON.stringify({
    version: 1,
    vaults: [{ host: VAULT_HOST, instance: new URL(VAULT_BASE).pathname.split("/").pop(), chainId: 11155111, serviceOwner: getAddress(serviceOwner) }],
    legacyRefusal: { hosts: [VAULT_HOST], refuseActions: ["auth", "link"], loginPreimage: "required" },
    chains: {
      11155111: {
        contracts,
        paymasters: ["0x777777777777AeC03fd955926DbF81597e66834C"],
        allowSelfPaid: false,
        allowedTargets: [],
        erc20: {},
        native: { transferTo: [], maxPerOp: "0" },
        gasCaps: {
          callGasLimit: "2000000", verificationGasLimit: "1000000", preVerificationGas: "500000",
          maxFeePerGas: "200000000000", maxPriorityFeePerGas: "10000000000",
          paymasterVerificationGasLimit: "500000", paymasterPostOpGasLimit: "200000",
        },
        maxValidUntilSeconds: 2400,
        minValidRemainingSeconds: 120,
        maxCallsPerOp: 8,
      },
    },
    auditFile: "lnurl-aa-audit.jsonl",
  }, null, 2);
}

async function policy(previous) {
  const k1 = () => randomBytes(32).toString("hex");
  const refused = r => r.status === 400 && r.text.includes("refused by the lnurl-aa policy");

  // 1. A vault login without a preimage (the current lnurl2evm deployment).
  const login = await vaultLogin("policy", 15_000);
  check("vault login without _ext_sb_k1pre: refused", refused(login.answer) && login.answer.text.includes("missing login preimage"), login.answer.text);
  check("vault login without _ext_sb_k1pre: vault got no signature", !login.logined);

  // 2. Other legacy LNURLs for the vault host.
  const cases = [
    ["action=auth", `${VAULT_BASE}/login?tag=login&k1=${k1()}&action=auth`, "action=auth is refused"],
    ["action=link", `${VAULT_BASE}/login?tag=login&k1=${k1()}&action=link`, "action=link is refused"],
    ["duplicate k1", `${VAULT_BASE}/login?tag=login&k1=${k1()}&k1=${k1()}&action=login`, "duplicate parameter 'k1'"],
    ["sig already in the URL", `${VAULT_BASE}/login?tag=login&k1=${k1()}&action=login&sig=00`, "already has a 'sig'"],
    ["k1 not bound to the preimage", `${VAULT_BASE}/login?tag=login&k1=${k1()}&action=login&_ext_sb_k1pre=${k1()}`, "does not match the login preimage"],
  ];
  for (const [name, url, reason] of cases) {
    const r = await api("policy", "POST", "/lnurlauth", { lnurl: lnurl(url) });
    check(`legacy gate, ${name}: refused`, refused(r) && r.text.includes(reason), r.text);
  }

  // 3. A login k1 with a valid preimage passes the gate. The vault does not
  // know this k1, so its own error comes back, not a policy refusal.
  const pre = randomBytes(32);
  const proven = `${VAULT_BASE}/login?tag=login&k1=${loginK1(VAULT_HOST, pre)}&action=login&_ext_sb_k1pre=${pre.toString("hex")}`;
  const p = await api("policy", "POST", "/lnurlauth", { lnurl: lnurl(proven) });
  check("legacy gate, valid preimage: passes the gate (vault answers)", !p.text.includes("refused by the lnurl-aa policy"), p.text);

  // 4. Another host is not gated: same answer as stock.
  const other = await api("policy", "POST", "/lnurlauth", { lnurl: lnurl(OTHER_HOST) });
  check("unlisted host: same answer as stock", JSON.stringify({ status: other.status, text: other.text }) === JSON.stringify(previous.otherHost), other.text);

  // 5. /lnurlauth/safeop with the real Safe from the vault login.
  const bad = await api("policy", "POST", "/lnurlauth/safeop", "{}");
  check("safeop, empty body: 400", bad.status === 400, bad.text.slice(0, 200));

  const params = previous.safeParams;
  // lnurl2evm sends saltNonce as JSON of a BigInt ("<digits>n"); phoenixd takes
  // decimal or 0x hex, so the client must convert it.
  console.log(`vault accAbstParams.saltNonce: ${JSON.stringify(params.saltNonce)}, threshold: ${JSON.stringify(params.threshold)}`);
  const saltNonce = BigInt(String(params.saltNonce).replace(/n$/, "")).toString();
  const owners = params.owners.map(o => getAddress(o.address));
  const userOp = sender => ({
    sender, nonce: "0", factory: null, factoryData: null, callData: "0x",
    callGasLimit: "100000", verificationGasLimit: "100000", preVerificationGas: "50000",
    maxFeePerGas: "1000000000", maxPriorityFeePerGas: "1000000",
    paymaster: null, paymasterVerificationGasLimit: null, paymasterPostOpGasLimit: null, paymasterData: null,
  });
  const now = Math.floor(Date.now() / 1000);
  const request = (safe, sender) => JSON.stringify({
    lnurl: lnurl(`${VAULT_BASE}/userOp/commit/${k1()}?tag=login&k1=${k1()}&action=auth`),
    safe, userOp: userOp(sender), validAfter: 0, validUntil: now + 1800,
  });
  const stranger = getAddress("0x" + randomBytes(20).toString("hex"));
  const wrongOwner = await api("policy", "POST", "/lnurlauth/safeop",
    request({ owners: [stranger, getAddress(previous.serviceOwner)], threshold: "2", saltNonce }, previous.safe));
  check("safeop, owner that is not this key: 403 at S2", wrongOwner.status === 403 && /^S2/.test(wrongOwner.json?.reason ?? ""), wrongOwner.json?.reason);
  check("safeop refusal: nothing signed", wrongOwner.json?.signed === false);

  // Real owners and Safe: S2 and S3 pass (phoenixd derives the vault's Safe
  // address), then S4 refuses the random k1.
  const real = await api("policy", "POST", "/lnurlauth/safeop",
    request({ owners, threshold: "2", saltNonce }, previous.safe));
  check("safeop, real Safe and random k1: 403 at S4 (S2 key and S3 Safe address match the vault)",
    real.status === 403 && /^S4/.test(real.json?.reason ?? ""), real.json?.reason);
  check("safeop, real Safe: summary names the vault's Safe", real.json?.safe?.toLowerCase() === previous.safe.toLowerCase(), real.json?.safe);
  check("safeop, real Safe: nothing signed", real.json?.signed === false);
  return { safeopReason: real.json?.reason, keyFingerprint: real.json?.keyFingerprint, safe: real.json?.safe };
}

const phase = process.argv[2];
const recorded = () => JSON.parse(readFileSync("/out/stock.json", "utf8")).summary;
let summary;
if (phase === "stock") summary = await stock();
else if (phase === "fork") summary = await fork(recorded());
else if (phase === "policy") summary = await policy(recorded());
else throw new Error("phase: stock | fork | policy");
writeFileSync(`/out/${phase}.json`, JSON.stringify({ summary, results }, null, 2));
const failed = results.filter(r => !r.ok).length;
console.log(`${phase}: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed);
