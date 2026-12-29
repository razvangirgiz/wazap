/**
 * The meaning-search model is woken before the search that needs it: when an
 * assistant connects, and when it looks a person or a chat up. A model asleep
 * takes seconds to load, longer than a search waits for it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { startHttpEndpoint } from "../dist/server.js";
import { registerTools } from "../dist/tools.js";
import { singletonSource } from "../dist/account-hub.js";
import { WhatsAppService } from "../dist/whatsapp.js";
import { connectedService, offlineConfig, stubAccountSource } from "./helpers.mjs";

const PEER = "40711111111@s.whatsapp.net";

/** A connected account with recall on and one message indexed, and every text the model is asked for. */
async function indexedAccount(t, { indexed = true } = {}) {
  const env = { WAZAP_RECALL: "local", WAZAP_EMBED_URL: "http://127.0.0.1:9" };
  const saved = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  let made;
  try {
    made = await connectedService(WhatsAppService, { prefix: "wazap-warm-", id: "40700000001@s.whatsapp.net", name: "Owner", config: { persistHistory: true } });
    await made.svc.bootStorage();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  t.after(() => made.svc.stop());
  const asked = [];
  const recall = made.svc.recallIndex;
  recall.recallEngine = async () => ({
    embed: async (texts, kind) => {
      asked.push({ texts, kind });
      return texts.map(() => [1, 0, 0]);
    },
    stop: async () => {},
  });
  if (indexed) {
    made.sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [{ key: { remoteJid: PEER, fromMe: false, id: "M1" }, messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: "factura e pe e-mail" } }],
    });
    await made.svc.recallIdle();
    assert.equal(recall.recallStatus().indexed, 1);
  }
  asked.length = 0;
  return { svc: made.svc, recall, asked };
}

/** The account's tools as an assistant's or a program's session calls them, in this answer format. */
function toolsOf(svc, assistant, format) {
  const handlers = new Map();
  registerTools({ registerTool: (name, _config, handler) => handlers.set(name, handler) }, singletonSource(svc), { allowWrite: false, assistant, format });
  return (name, args) => handlers.get(name)(args);
}

test("a model quiet for over a minute is woken once; one just used is left alone", async (t) => {
  const { svc, recall, asked } = await indexedAccount(t);
  svc.warmRecall();
  assert.deepEqual(asked, [], "it embedded a message a moment ago");
  recall.modelAskedAt = Date.now() - 61_000;
  svc.warmRecall();
  svc.warmRecall();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked.length, 1);
  assert.equal(asked[0].kind, "query");
});

test("nothing indexed yet loads no model, and a model that fails to wake is no error", async (t) => {
  const empty = await indexedAccount(t, { indexed: false });
  empty.svc.warmRecall();
  assert.equal(empty.recall.modelAskedAt, 0);
  const { svc, recall } = await indexedAccount(t);
  recall.recallEngine = () => Promise.reject(new Error("no server"));
  recall.modelAskedAt = 0;
  assert.doesNotThrow(() => svc.warmRecall());
  recall.modelAskedAt = 0;
  recall.recallStatus = () => {
    throw new Error("the database is gone");
  };
  assert.doesNotThrow(() => svc.warmRecall());
  await new Promise((resolve) => setImmediate(resolve));
});

test("an assistant looking someone up wakes the model; a program on a timer, and tools that lead nowhere near a search, do not", async (t) => {
  const { svc, recall, asked } = await indexedAccount(t);
  const quiet = () => {
    asked.length = 0;
    recall.modelAskedAt = 0;
  };
  for (const [assistant, format, name, args, woken] of [
    [true, "text", "find_contact", { name: "Ana" }, 1],
    [true, "text", "list_chats", { filter: "all", limit: 5 }, 1],
    [true, "full", "list_chats", { filter: "all", limit: 5 }, 1],
    [false, "full", "list_chats", { filter: "all", limit: 5 }, 0],
    [false, "text", "list_chats", { filter: "all", limit: 5 }, 0],
    [true, "text", "get_status", {}, 0],
  ]) {
    quiet();
    await toolsOf(svc, assistant, format)(name, args);
    assert.equal(asked.length, woken, `${name} from ${assistant ? "an assistant" : "a program"} in a ${format} session`);
  }
});

test("an assistant's initialize wakes the model; a program's does not", async (t) => {
  let woken = 0;
  const wa = { getStatus: () => ({ status: "connected", status_since: new Date().toISOString() }), warmRecall: () => void woken++ };
  const config = offlineConfig("wazap-warm-http-", { readOnly: false });
  const stop = new AbortController();
  t.after(() => {
    stop.abort();
    rmSync(config.dataDir, { recursive: true, force: true });
  });
  const port = await startHttpEndpoint(stubAccountSource(wa), config, {
    host: "127.0.0.1",
    port: 0,
    openRead: false,
    credentials: [{ token: "T", write: false, label: "token:t" }],
    signal: stop.signal,
  });
  const connect = async (name) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer T" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version: "1" } } }),
    });
    assert.equal(res.status, 200);
    await res.text();
  };
  await connect("hermi-brief");
  assert.equal(woken, 0);
  await connect("Anthropic/ClaudeAI");
  assert.equal(woken, 1);
});

test("over HTTP it is the client that counts, not its answer format, and a revived session counts as an assistant's only when its format says so", async (t) => {
  for (const [answerFormat, name, wakes, revivedWakes] of [
    ["auto", "claude-code", 1, 1],
    ["auto", "hermi-brief", 0, 0],
    ["full", "claude-code", 1, 0],
    ["text", "hermi-brief", 0, 0],
  ]) {
    let woken = 0;
    const wa = { getStatus: () => ({ status: "connected", status_since: new Date().toISOString() }), warmRecall: () => void woken++ };
    const config = { ...offlineConfig("wazap-warm-format-", { readOnly: false }), answerFormat };
    const stops = [];
    t.after(() => {
      for (const stop of stops) stop.abort();
      rmSync(config.dataDir, { recursive: true, force: true });
    });
    const serve = async () => {
      const stop = new AbortController();
      stops.push(stop);
      const port = await startHttpEndpoint(stubAccountSource(wa), config, {
        host: "127.0.0.1",
        port: 0,
        openRead: false,
        credentials: [{ token: "T", write: false, label: "token:t" }],
        signal: stop.signal,
      });
      return async (body, sid) => {
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer T", ...(sid === undefined ? {} : { "mcp-session-id": sid }) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
        });
        assert.equal(res.status, 200);
        await res.text();
        return res.headers.get("mcp-session-id") ?? sid;
      };
    };
    const lookup = { method: "tools/call", params: { name: "list_chats", arguments: {} } };
    const label = `${name} under ${answerFormat}`;
    const post = await serve();
    const sid = await post({ method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version: "1" } } });
    woken = 0;
    await post(lookup, sid);
    assert.equal(woken, wakes, label);
    woken = 0;
    // Another process on the same data dir: it never hears the client's name.
    await (await serve())(lookup, sid);
    assert.equal(woken, revivedWakes, `${label}, revived`);
  }
});
