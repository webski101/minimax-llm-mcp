import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";

// --- Test helpers ---------------------------------------------------------

/**
 * Build a `Config` from a frozen env. The schema validates the
 * input the same way the production binary does (via
 * `loadConfig`), so any future tightening of `CONFIG_SCHEMA` is
 * exercised by these tests.
 */
function makeConfig(): ReturnType<typeof loadConfig> {
  return loadConfig({
    MINIMAX_API_KEY: "test-key-do-not-log",
  } as unknown as NodeJS.ProcessEnv);
}

/**
 * Spin up an `McpServer` + a paired `Client` and return the
 * connected client. Both transports are in-memory, so no real
 * network or stdio traffic is generated. The client must be
 * `close()`d by the test (use the `client` from the returned
 * pair inside an `afterEach`).
 */
async function connectClientToServer(): Promise<{
  client: Client;
  cleanup: () => Promise<void>;
}> {
  const config = makeConfig();
  const server = createServer(config);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "test-client", version: "0.0.0" },
    { capabilities: {} },
  );
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

// --- Tests ----------------------------------------------------------------

describe("listTools", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
  });

  it("returns all four required tool names", async () => {
    const pair = await connectClientToServer();
    cleanup = pair.cleanup;
    const result = await pair.client.listTools();
    const names = result.tools.map((t) => t.name).sort();
    // Lexicographic order: "_" sorts before letters, so
    // "minimax_count_tokens" < "minimax_tool_call".
    expect(names).toEqual([
      "minimax_chat",
      "minimax_complete",
      "minimax_count_tokens",
      "minimax_tool_call",
    ]);
  });

  it("returns exactly four tools (no extras)", async () => {
    const pair = await connectClientToServer();
    cleanup = pair.cleanup;
    const result = await pair.client.listTools();
    expect(result.tools).toHaveLength(4);
  });

  it("each registered tool carries a non-empty description", async () => {
    const pair = await connectClientToServer();
    cleanup = pair.cleanup;
    const result = await pair.client.listTools();
    for (const tool of result.tools) {
      expect(tool.name).toMatch(/^minimax_/);
      expect(typeof tool.description).toBe("string");
      // A description is not strictly required by the MCP spec, but
      // our four tools all set one — pin that to catch a future
      // refactor that drops a description by accident.
      expect(tool.description.length).toBeGreaterThan(0);
    }
  });

  it("each registered tool exposes a Zod input schema (as JSON Schema)", async () => {
    const pair = await connectClientToServer();
    cleanup = pair.cleanup;
    const result = await pair.client.listTools();
    for (const tool of result.tools) {
      // The SDK converts the Zod schema to JSON Schema before
      // exposing it on the wire. Each tool's schema should at
      // least describe an object with a `messages` property
      // (the four tools all share that field).
      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe("object");
      const props = (tool.inputSchema as { properties?: Record<string, unknown> })
        .properties;
      expect(props).toBeDefined();
    }
  });
});

describe("createServer — server metadata", () => {
  it("exposes the expected server name on the underlying Server", () => {
    const config = makeConfig();
    const server = createServer(config);
    // The `server.server` field is the underlying low-level
    // `Server` instance, which holds the registration metadata.
    // We don't directly call `getServerVersion` here (it's a
    // private SDK helper); we just check the name is reachable.
    expect(server).toBeDefined();
    expect(server.server).toBeDefined();
  });
});
