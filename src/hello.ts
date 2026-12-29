/**
 * A server built only once its client has said who it is. Over stdio the
 * server exists before any message, but what it lists and answers depends on
 * the client (an assistant gets its answers as text, client-name.ts), so the
 * transport is started first, its first request (the initialize) read, and the
 * server that answers it built from the client it names. That request, any
 * notification ahead of it and every message after it then reach the server in
 * order, as if it had been listening all along.
 */
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, isInitializeRequest, isJSONRPCRequest, type Implementation, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { withCode } from "./error-code.js";
import { log } from "./logger.js";

/** What `build` hands back: anything that serves a transport, an McpServer or a low-level Server. */
interface Connectable {
  connect(transport: Transport): Promise<void>;
}

/**
 * The real transport, seen by the server it was held for: messages that
 * arrived before the server was built come first, then the live ones.
 */
class HeldTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private live = false;

  constructor(
    private readonly inner: Transport,
    private readonly held: JSONRPCMessage[]
  ) {
    inner.onclose = () => this.onclose?.();
    inner.onerror = (error) => this.onerror?.(error);
    inner.onmessage = (message) => {
      if (this.live) this.onmessage?.(message);
      else this.held.push(message);
    };
  }

  get sessionId(): string | undefined {
    return this.inner.sessionId;
  }

  async start(): Promise<void> {
    // The inner transport is already reading; the server's own connect only sets the handlers.
    queueMicrotask(() => {
      for (const message of this.held.splice(0)) this.onmessage?.(message);
      this.live = true;
    });
  }

  send(message: JSONRPCMessage, options?: Parameters<Transport["send"]>[1]): Promise<void> {
    return this.inner.send(message, options);
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

/**
 * The answer to a request that may come ahead of the initialize, the one the
 * built server would give: a client of a newer protocol asks `server/discover`
 * first and falls back to initialize when refused, and a ping may come at any
 * time. Building the server for either would serve that client unnamed, an
 * assistant getting a program's answers; holding it would leave both waiting.
 */
function answerBeforeHello(message: JSONRPCMessage): JSONRPCMessage | undefined {
  if (!isJSONRPCRequest(message)) return undefined;
  if (message.method === "ping") return { jsonrpc: "2.0", id: message.id, result: {} };
  if (message.method !== "server/discover") return undefined;
  return { jsonrpc: "2.0", id: message.id, error: { code: ErrorCode.MethodNotFound, message: "Method not found" } };
}

/**
 * Start `transport` now and serve it with what `build` makes from the client
 * the first request names (undefined when that request is not an initialize;
 * what answerBeforeHello answers does not count as one). A notification names
 * nobody, so one that comes ahead of it (Antigravity sends
 * `notifications/roots/list_changed`) is held for the server, not taken for it.
 * Returns once the transport is reading, not when a client arrives; a build
 * that fails is logged and `onFailure` decides what follows.
 */
export async function serveOnHello(
  transport: Transport,
  build: (client: Implementation | undefined) => Connectable | Promise<Connectable>,
  onFailure: (err: unknown) => void = (err) => log(`MCP session could not start${withCode(err)}`)
): Promise<void> {
  const held: JSONRPCMessage[] = [];
  let greeted = false;
  let hello: (message: JSONRPCMessage) => void = () => {};
  const first = new Promise<JSONRPCMessage>((resolve) => {
    hello = resolve;
  });
  transport.onmessage = (message) => {
    const early = greeted ? undefined : answerBeforeHello(message);
    if (early !== undefined) {
      transport.send(early).catch(onFailure);
      return;
    }
    held.push(message);
    if (greeted || !isJSONRPCRequest(message)) return;
    greeted = true;
    hello(message);
  };
  await transport.start();
  void first
    .then(async (message) => {
      const client = isInitializeRequest(message) ? message.params.clientInfo : undefined;
      const server = await build(client);
      await server.connect(new HeldTransport(transport, held));
    })
    .catch(onFailure);
}
