import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

export async function connect(t, createServer) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map();
  let id = 0;
  client.onmessage = message => pending.get(message.id)?.(message);
  await client.start();
  const handle = serveStdio(createServer, { transport });
  t.after(() => handle.close());
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    pending.set(requestId, resolve);
    client.send({ jsonrpc: "2.0", id: requestId, method, params }).catch(reject);
  });
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const call = async (name, args = {}) => {
    const answer = await rpc("tools/call", { name, arguments: args });
    if (answer.error) return { error: true, text: answer.error.message };
    return { error: answer.result.isError === true, text: answer.result.content[0].text };
  };
  return { rpc, call };
}
