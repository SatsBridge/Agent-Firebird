import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PhoenixdClient } from "../dist/phoenixd/client.js";
import { incoming } from "./receipt.mjs";

const peerUrl = "http://phoenixd-peer:9740";
const peerPassword = readFileSync("/run/secrets/phoenixd_peer_password", "utf8").trim();
assert.ok(peerPassword, "Peer password secret is empty");
const peer = new PhoenixdClient(peerUrl, peerPassword);
const child = spawn(process.execPath, ["dist/index.js"], { stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: child.stdout });
const pending = new Map();
let requestId = 0;

function rejectPending(error) {
  for (const request of pending.values()) request.reject(error);
  pending.clear();
}
child.on("error", rejectPending);
child.on("exit", () => rejectPending(new Error("MCP process exited")));
child.stdin.on("error", () => rejectPending(new Error("MCP input closed")));
lines.on("line", line => {
  try {
    const message = JSON.parse(line);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error("MCP protocol error"));
    else request.resolve(message.result);
  } catch {
    rejectPending(new Error("MCP emitted invalid JSON"));
  }
});

function rpc(method, params = {}) {
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out. Any payment outcome must be reconciled before retrying.`));
    }, 310_000);
    pending.set(id, {
      resolve: result => { clearTimeout(timer); resolve(result); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", error => {
      if (error) rejectPending(new Error("Could not write to MCP"));
    });
  });
}

async function tool(name, args = {}) {
  const result = await rpc("tools/call", { name, arguments: args });
  assert.ok(!result.isError, `${name}: ${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

const mainPassword = readFileSync("/run/secrets/phoenixd_password", "utf8").trim();

try {
  assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--init"),
    "Usage: node e2e/payments.mjs [--init]");
  const amountSat = Number(process.env.E2E_AMOUNT_SAT ?? 10);
  assert.ok(Number.isSafeInteger(amountSat) && amountSat > 0, "E2E_AMOUNT_SAT must be a positive safe integer");
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "firebird-e2e", version: "1" },
  });
  assert.equal(initialized.serverInfo.name, "firebird-phoenixd");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const tools = await rpc("tools/list");
  for (const name of ["create_invoice", "decode_invoice", "pay_invoice", "get_outgoing_by_hash", "get_incoming_by_hash",
    "decode_offer", "create_offer", "get_outgoing_by_id", "list_incoming", "list_outgoing", "get_policy"]) {
    assert.ok(tools.tools.some(tool => tool.name === name), `Missing tool ${name}`);
  }

  const mainInfo = await tool("get_info");
  const peerInfo = await peer.getInfo();
  assert.equal(mainInfo.chain, "testnet3");
  assert.equal(peerInfo.chain, "testnet3");
  assert.notEqual(mainInfo.nodeId, peerInfo.nodeId, "The E2E peer must use its own wallet seed");
  const mainBalance = await tool("get_balance");
  const peerBalance = await peer.getBalance();
  const mainAddress = await tool("get_swap_in_address");
  const peerAddressInfo = await peer.getSwapInAddress();
  assert.notEqual(mainAddress.address, peerAddressInfo.address);
  console.log(JSON.stringify({
    main: { nodeId: mainInfo.nodeId, balanceSat: mainBalance.balanceSat, channels: mainInfo.channels.length, address: mainAddress.address },
    peer: { nodeId: peerInfo.nodeId, balanceSat: peerBalance.balanceSat, channels: peerInfo.channels.length, address: peerAddressInfo.address },
  }, null, 2));

  if (process.argv[2] === "--init") {
    console.log("E2E wallets initialized. Fund both testnet3 addresses and wait for spendable balances and channels.");
  } else {
    assert.ok(mainInfo.channels.length > 0 && peerInfo.channels.length > 0
      && mainBalance.balanceSat > amountSat && peerBalance.balanceSat > amountSat,
    "E2E wallets need channels and spendable testnet sats for the payment amount plus routing fees. Fund the addresses above, then rerun.");

    const policy = await tool("get_policy");
    assert.equal(policy.mode, "enforce");
    assert.equal(policy.spend_enabled, true);
    assert.ok(amountSat <= policy.limits.max_payment_sat, "E2E_AMOUNT_SAT is over max_payment_sat of the E2E policy");

    const unknown = await tool("get_incoming_by_hash", { paymentHash: "00".repeat(32) });
    assert.deepEqual(unknown, { status: "unknown" });

    const toPeer = await peer.createInvoice({ amountSat, description: "Firebird E2E main to peer", expirySeconds: 600 });
    const decoded = await tool("decode_invoice", { invoice: toPeer.serialized });
    assert.equal(decoded.chain, "testnet3");
    assert.equal(decoded.paymentHash, toPeer.paymentHash);
    assert.equal(decoded.amount, amountSat * 1000);
    assert.equal(decoded.description, "Firebird E2E main to peer");
    // Print the hash before paying so an interrupted run can be reconciled.
    console.log(`Paying main -> peer, paymentHash=${toPeer.paymentHash}`);
    const paid = await tool("pay_invoice", { invoice: toPeer.serialized });
    assert.equal(paid.paymentHash, toPeer.paymentHash);
    assert.equal(paid.recipientAmountSat, amountSat);
    assert.ok(!("paymentPreimage" in paid));
    const outgoing = await tool("get_outgoing_by_hash", { paymentHash: toPeer.paymentHash });
    assert.equal(outgoing.status, "succeeded");
    assert.equal(outgoing.sentSat, amountSat + outgoing.routingFeeSat);
    await incoming(peerUrl, peerPassword, toPeer.paymentHash, amountSat);
    console.log("PASS main -> peer settled on both wallets");

    const toMain = await tool("create_invoice", { amountSat, description: "Firebird E2E peer to main", expirySeconds: 600 });
    const unpaid = await tool("get_incoming_by_hash", { paymentHash: toMain.paymentHash });
    assert.equal(unpaid.status, "pending");
    assert.ok(unpaid.expiresAt > Date.now());
    console.log(`Paying peer -> main, paymentHash=${toMain.paymentHash}`);
    const returned = await peer.payInvoice(toMain.serialized);
    assert.equal(returned.paymentHash, toMain.paymentHash);
    assert.equal(returned.recipientAmountSat, amountSat);
    const peerOutgoing = await peer.getOutgoingByHash(toMain.paymentHash);
    assert.equal(peerOutgoing.status, "succeeded");
    await incoming("http://phoenixd:9740", mainPassword, toMain.paymentHash, amountSat);
    const received = await tool("get_incoming_by_hash", { paymentHash: toMain.paymentHash });
    assert.equal(received.status, "paid");
    assert.equal(received.receivedSat, amountSat);
    assert.ok(!JSON.stringify(received).includes("preimage"));
    console.log("PASS peer -> main settled on both wallets");

    const mainOffer = (await tool("create_offer", { amountSat, description: "Firebird E2E offer to main" })).offer;
    const mainOfferDecoded = await tool("decode_offer", { offer: mainOffer });
    assert.equal(mainOfferDecoded.chain, "testnet3");
    assert.equal(mainOfferDecoded.amount, amountSat * 1000);
    assert.equal(mainOfferDecoded.description, "Firebird E2E offer to main");
    console.log("PASS own offer created and decoded");

    // descriptionHash invoice with an external ID, found unpaid and then paid through list_incoming.
    const externalId = `firebird-e2e-${Date.now()}`;
    const descriptionHash = "5f".repeat(32);
    const hashed = await tool("create_invoice", { amountSat, descriptionHash, externalId, expirySeconds: 600 });
    const listed = await tool("list_incoming", { externalId, includeUnpaid: true });
    assert.deepEqual(listed.map(row => [row.paymentHash, row.isPaid, row.externalId]), [[hashed.paymentHash, false, externalId]]);
    console.log(`Paying peer -> main descriptionHash invoice, paymentHash=${hashed.paymentHash}`);
    await peer.payInvoice(hashed.serialized);
    await incoming("http://phoenixd:9740", mainPassword, hashed.paymentHash, amountSat);
    const settled = await tool("list_incoming", { externalId });
    assert.equal(settled.length, 1);
    assert.equal(settled[0].isPaid, true);
    assert.equal(settled[0].receivedSat, amountSat);
    assert.ok(!/preimage|lntb/.test(JSON.stringify(settled)));
    console.log("PASS descriptionHash invoice found by externalId, unpaid then paid");

    const overSat = policy.limits.max_payment_sat + 1;
    const over = await peer.createInvoice({ amountSat: overSat, description: "Firebird E2E over the limit", expirySeconds: 600 });
    const history = async () => (await tool("list_outgoing", { includeUnsuccessful: true })).map(row => row.paymentId);
    const before = await history();
    console.log(`Expecting a refusal of ${overSat} sat, paymentHash=${over.paymentHash}`);
    const refused = await rpc("tools/call", { name: "pay_invoice", arguments: { invoice: over.serialized } });
    assert.equal(refused.isError, true, "A payment over the limit was not refused");
    assert.equal(JSON.parse(refused.content[0].text).code, "max_payment");
    assert.equal((await tool("get_outgoing_by_hash", { paymentHash: over.paymentHash })).status, "none");
    assert.deepEqual(await history(), before);
    console.log("PASS payment over max_payment_sat refused and not sent");
  }
} catch (error) {
  // Client errors may contain raw upstream responses and payment preimages.
  console.error(error instanceof assert.AssertionError ? error.message : `E2E failed (${error.name}). Reconcile any printed payment hash before retrying.`);
  process.exitCode = 1;
} finally {
  child.stdin.end();
  child.kill("SIGTERM");
  lines.close();
}
