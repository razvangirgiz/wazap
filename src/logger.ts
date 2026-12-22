/**
 * stdout is the MCP JSON-RPC channel, so every human-readable line goes to
 * stderr. Anything else on stdout corrupts the protocol stream.
 */

const PREFIX = "[wazap]";

let stamped = false;

/**
 * Put the time (UTC) on every line from here on. For a server, whose log is
 * read days later to learn when something was slow or went down; a command's
 * lines go to the person waiting on them and stay bare.
 */
export function stampLogs(on = true): void {
  stamped = on;
}

const prefix = (): string => (stamped ? `${PREFIX} ${new Date().toISOString()}` : PREFIX);

export function log(...args: unknown[]): void {
  console.error(prefix(), ...args);
}

export function logError(context: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`${prefix()} ERROR (${context}):`, message);
}

/** CLI output for a human at a terminal. Also stderr, for the same reason. */
export function say(...args: unknown[]): void {
  console.error(...args);
}
