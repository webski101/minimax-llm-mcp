// CLI entry point for `minimax-llm-mcp`.
//
// `tsup` bundles this file to `dist/index.js`, which `package.json`'s
// `bin` field points at. When the binary is invoked (typically by
// an MCP client like Claude Desktop or CyOps), this module:
//   1. Loads the runtime config from `process.env` via
//      `loadConfig` (which throws `ConfigError` and exits 1 on
//      missing/invalid `MINIMAX_API_KEY`).
//   2. Starts the stdio transport, which begins reading JSON-RPC
//      messages from stdin and writing responses to stdout.
//
// The process keeps running until the transport is closed by the
// parent MCP client. Per the parent plan AC-8, a missing
// `MINIMAX_API_KEY` causes `loadConfig` to throw — and since the
// transport is stdio, we surface the error to stderr and exit
// with code 1, never throwing from the entry point.

import { loadConfig } from "./config.js";
import { startStdioServer } from "./transports/stdio.js";

/** Server name (exposed in the MCP `initialize` response). */
export const SERVER_NAME = "minimax-llm-mcp";

/** Server version (exposed in the MCP `initialize` response). */
export const SERVER_VERSION = "0.1.0";

/**
 * Boot the stdio server. Logs any fatal error to stderr and
 * exits with code 1.
 */
async function main(): Promise<void> {
  const config = loadConfig(process.env);
  await startStdioServer(config);
}

main().catch((err: unknown) => {
  // Best-effort stderr log. Do not re-throw from the entry point
  // — the binary is the process root and a throw would produce
  // an unhandled rejection that some hosts render as a stack
  // trace on the JSON-RPC stream, contaminating it.
  const detail = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-console
  console.error(`minimax-llm-mcp: fatal: ${detail}`);
  process.exit(1);
});
