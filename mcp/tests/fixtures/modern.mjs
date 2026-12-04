// A client of the 2026-07-28 revision.
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

export async function connectModern(t, createServer, capabilities = { elicitation: { form: {} } }) {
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
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  };
  const call = async (name, args = {}, retry = {}) => {
    const answer = await rpc("tools/call", { name, arguments: args, ...retry, _meta });
    if (answer.error) return { error: true, text: answer.error.message };
    const { result } = answer;
    if (result.resultType === "input_required") {
      return { asked: result.inputRequests.approve.params, state: result.requestState };
    }
    return { error: result.isError === true, text: result.content[0].text };
  };
  const reply = (name, args, question, response = { action: "accept", content: { approve: true } }) =>
    call(name, args, { inputResponses: { approve: response }, requestState: question.state });
  return { call, reply };
}
