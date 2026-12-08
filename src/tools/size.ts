import { InMemoryTransport, LATEST_PROTOCOL_VERSION, type McpServer } from "@modelcontextprotocol/server";

const TIMEOUT_MS = 10_000;

/**
 * Size in characters of the `tools/list` result as a client receives it: connects `server` to an
 * in-memory transport, sends initialize, notifications/initialized and tools/list as raw JSON-RPC,
 * and returns `JSON.stringify(result.tools).length`. Closes the server's connection afterwards,
 * so pass a server nothing else uses.
 */
export async function toolListChars(server: McpServer): Promise<number> {
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  try {
    const result = await new Promise<{ tools: unknown[] }>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("timed out waiting for tools/list"));
      }, TIMEOUT_MS);
      const fail = (err: unknown): void => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      client.onmessage = (msg) => {
        const m = msg as { id?: number; result?: unknown; error?: { message?: string } };
        if (m.id === 1) {
          if (m.error !== undefined) {
            fail(new Error(m.error.message ?? "initialize failed"));
            return;
          }
          client
            .send({ jsonrpc: "2.0", method: "notifications/initialized" })
            .then(() => client.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }))
            .catch(fail);
        } else if (m.id === 2) {
          if (m.error !== undefined) {
            fail(new Error(m.error.message ?? "tools/list failed"));
            return;
          }
          clearTimeout(timer);
          resolve(m.result as { tools: unknown[] });
        }
      };
      client
        .start()
        .then(() =>
          client.send({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              capabilities: {},
              clientInfo: { name: "handproof-size", version: "0.0.0" },
            },
          }),
        )
        .catch(fail);
    });
    return JSON.stringify(result.tools).length;
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
