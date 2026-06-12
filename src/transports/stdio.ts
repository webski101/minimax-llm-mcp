// Stdio transport for the MCP server.
//
// `startStdioServer` is the binary entry point: it builds a server
// from the supplied `Config`, connects it to the SDK's
// `StdioServerTransport` (which reads JSON-RPC messages from
// stdin and writes to stdout), and resolves once the connection
// is established. The process then keeps running until the
// transport is closed (typically by the parent MCP client).
//
// Per the parent plan AC-2, the stdio boot is the default
// transport: the `bin/minimax-llm-mcp` entry in `package.json`
// points at the bundled `dist/index.js`, which calls
// `startStdioServer(loadConfig(process.env))`.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Config } from "../config.js";
import { createServer } from "../server.js";

/**
 * Build the MCP server from `config` and connect it to a
 * `StdioServerTransport`. Resolves once the transport is
 * connected; the process then continues to run (handling
 * requests) until the transport is closed.
 */
export async function startStdioServer(config: Config): Promise<void> {
  const server = createServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
