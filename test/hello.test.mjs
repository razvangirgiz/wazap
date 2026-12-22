/**
 * What a client may send before it says who it is. A client of a newer
 * protocol asks `server/discover` first and falls back to initialize once
 * refused; that must not cost an assistant its name, and with it the text
 * answers it is meant to get (client-name.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { serveOnHello } from "../dist/hello.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const initialize = { jsonrpc: "2.0", id: 9, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "antigravity-client", version: "1" } } };

/** Feed `messages` to a held transport: who the server was built for, what it then received, what was answered ahead of it. */
async function hello(messages) {
  const sent = [];
  const built = [];
  const received = [];
  const transport = { start: async () => {}, close: async () => {}, send: async (message) => void sent.push(message) };
  await serveOnHello(transport, (client) => {
    built.push(client?.name);
    return {
      connect: async (held) => {
        held.onmessage = (message) => received.push(message.method);
        await held.start();
      },
    };
  });
  for (const message of messages) {
    transport.onmessage(message);
    await tick();
  }
  return { sent, built, received };
}

test("server/discover ahead of the initialize is refused at once, and the server is built for the client that then names itself", async () => {
  const seen = await hello([{ jsonrpc: "2.0", id: 0, method: "server/discover", params: {} }, initialize]);
  assert.deepEqual(seen.sent, [{ jsonrpc: "2.0", id: 0, error: { code: -32601, message: "Method not found" } }]);
  assert.deepEqual(seen.built, ["antigravity-client"]);
  assert.deepEqual(seen.received, ["initialize"]);
});

test("a ping ahead of the initialize is answered; one after it reaches the server", async () => {
  const seen = await hello([{ jsonrpc: "2.0", id: "p", method: "ping" }, initialize, { jsonrpc: "2.0", id: 10, method: "ping" }]);
  assert.deepEqual(seen.sent, [{ jsonrpc: "2.0", id: "p", result: {} }]);
  assert.deepEqual(seen.built, ["antigravity-client"]);
  assert.deepEqual(seen.received, ["initialize", "ping"]);
});

test("a client that never initializes is still served, unnamed", async () => {
  const seen = await hello([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]);
  assert.deepEqual(seen.sent, []);
  assert.deepEqual(seen.built, [undefined]);
  assert.deepEqual(seen.received, ["tools/list"]);
});
