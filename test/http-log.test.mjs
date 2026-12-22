import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { httpRequestLog, logLabel } from "../dist/http-log.js";
import { log, logError, stampLogs } from "../dist/logger.js";

test("log labels strip quotes, backslashes, terminal escapes and line separators, and stay bounded", () => {
  const label = logLabel('a"b\\c\nd\r\te\x1b\u2028' + "x".repeat(1000));
  assert.equal(label.length, 60);
  assert.match(label, /^abcdex+$/);
});

test("aborted HTTP requests use the same sanitized route/RPC fields", () => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    const req = {
      method: "POST",
      originalUrl: "/authorize?state=SECRET",
      body: { method: { toString: "invalid" } },
      headers: { accept: "SECRET" },
    };
    const res = Object.assign(new EventEmitter(), { writableEnded: false });
    let next = false;
    httpRequestLog(req, res, () => {
      next = true;
    });
    res.emit("close");
    assert.equal(next, true);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /HTTP POST \/authorize rpc=other .*client closed/);
    assert.doesNotMatch(lines[0], /SECRET/);
  } finally {
    console.error = original;
  }
});

test("the request line counts the body bytes written, strings by their UTF-8 length, and says the encoding", () => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    const req = { method: "POST", originalUrl: "/mcp", body: { method: "tools/list" }, headers: { accept: "application/json, text/event-stream" } };
    const headers = { "content-encoding": "gzip" };
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      writableEnded: true,
      getHeader: (name) => headers[name],
      write: () => true,
      end: () => undefined,
    });
    httpRequestLog(req, res, () => {});
    res.write("ăî");
    res.write(Buffer.alloc(10));
    res.end(new Uint8Array(5), () => {});
    res.emit("finish");
    assert.match(lines[0], /HTTP POST \/mcp rpc=tools\/list .* -> 200 \(\d+ms\) bytes=19 enc=gzip$/);
  } finally {
    console.error = original;
  }
});

test("a tools/call line names the tool, only when it is one of ours", () => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    for (const params of [{ name: "search", arguments: { query: "SECRET" } }, { name: "search_messages" }, { name: "SECRET" }, { name: { a: 1 } }, null, undefined]) {
      const req = { method: "POST", originalUrl: "/mcp", body: { method: "tools/call", params }, headers: {} };
      const res = Object.assign(new EventEmitter(), { writableEnded: false });
      httpRequestLog(req, res, () => {});
      res.emit("close");
    }
    const req = { method: "POST", originalUrl: "/mcp", body: { method: "prompts/get", params: { name: "search" } }, headers: {} };
    const res = Object.assign(new EventEmitter(), { writableEnded: false });
    httpRequestLog(req, res, () => {});
    res.emit("close");
  } finally {
    console.error = original;
  }
  assert.match(lines[0], /rpc=tools\/call tool=search noauth/);
  assert.match(lines[1], /tool=search_messages noauth/, "a compatibility name no list shows");
  for (const line of lines.slice(2, 6)) assert.match(line, /rpc=tools\/call tool=other noauth/);
  assert.match(lines[6], /rpc=prompts\/get noauth/);
  assert.doesNotMatch(lines.join("\n"), /SECRET/);
});

test("a server's log lines carry the time once stamped; a command's stay bare", () => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    log("bare");
    stampLogs();
    log("connected", "again");
    logError("whatsapp", new Error("down"));
  } finally {
    stampLogs(false);
    console.error = original;
  }
  assert.equal(lines[0], "[wazap] bare");
  assert.match(lines[1], /^\[wazap\] \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z connected again$/);
  assert.match(lines[2], /^\[wazap\] \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z ERROR \(whatsapp\): down$/);
});
