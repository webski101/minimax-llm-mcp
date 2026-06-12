import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  EMBED_INPUT_SCHEMA,
  EMBED_TOOL_NAME,
  EmbeddingDisabledError,
  handleEmbed,
  type EmbedInput,
} from "../src/tools/embed.js";
import {
  M3_MODEL,
  type EmbeddingsRequest,
  type EmbeddingsResponse,
  type MiniMaxClient,
} from "../src/client.js";
import { ErrorCategory, type ErrorData } from "../src/errors.js";
import { createServer, SERVER_NAME } from "../src/server.js";
import { loadConfig } from "../src/config.js";

// --- Test fixtures ---------------------------------------------------------

const SAMPLE_EMBEDDING_VECTOR_1 = [0.1, 0.2, 0.3];
const SAMPLE_EMBEDDING_VECTOR_2 = [0.4, 0.5, 0.6];

const SAMPLE_EMBEDDING_RESPONSE: EmbeddingsResponse = {
  object: "list",
  data: [
    { index: 0, object: "embedding", embedding: SAMPLE_EMBEDDING_VECTOR_1 },
    { index: 1, object: "embedding", embedding: SAMPLE_EMBEDDING_VECTOR_2 },
  ],
  model: M3_MODEL,
  usage: { prompt_tokens: 4, total_tokens: 4 },
};

// --- Test helpers ---------------------------------------------------------

/**
 * Build a `MiniMaxClient` stub whose `embeddings` method records
 * its calls and returns the next response (or throws the next
 * error) from a queue.
 */
function makeClientStub(
  outcomes: Array<EmbeddingsResponse | Error>,
): { client: MiniMaxClient; calls: EmbeddingsRequest[] } {
  const calls: EmbeddingsRequest[] = [];
  const client = {
    embeddings: vi.fn(
      async (
        request: EmbeddingsRequest,
        _signal?: AbortSignal,
      ): Promise<EmbeddingsResponse> => {
        calls.push(request);
        const next = outcomes.shift();
        if (next === undefined) {
          throw new Error("client.embeddings called more times than mocked");
        }
        if (next instanceof Error) {
          throw next;
        }
        return next;
      },
    ),
    chatCompletion: vi.fn(),
    streamChatCompletion: vi.fn(),
  } as unknown as MiniMaxClient;
  return { client, calls };
}

async function captureAsync(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected fn to throw");
}

function makeConfig(overrides: Record<string, string> = {}) {
  // `MINIMAX_EMBEDDING_ENABLED` is a boolean in the Config type but
  // it's read from `process.env`, so the schema accepts the string
  // forms "true" / "false". We coerce to string here for the
  // boolean-typed callers above.
  return loadConfig({
    MINIMAX_API_KEY: "test-key-do-not-log",
    ...overrides,
  } as unknown as NodeJS.ProcessEnv);
}

/**
 * Spin up an MCP server + a paired `Client` and return the
 * connected client. Both transports are in-memory.
 */
async function connectClientToServer(enabled: boolean) {
  const config = makeConfig({
    MINIMAX_EMBEDDING_ENABLED: enabled ? "true" : "false",
  });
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

// --- Tests: enabled path ---------------------------------------------------

describe("handleEmbed — enabled path", () => {
  it("returns embeddings, model, and usage for a single text input", async () => {
    const { client, calls } = makeClientStub([SAMPLE_EMBEDDING_RESPONSE]);
    const input: EmbedInput = { input: "hello" };
    const result = await handleEmbed(client, input, { enabled: true });
    expect(result.embeddings).toEqual([
      { index: 0, object: "embedding", embedding: SAMPLE_EMBEDDING_VECTOR_1 },
      { index: 1, object: "embedding", embedding: SAMPLE_EMBEDDING_VECTOR_2 },
    ]);
    expect(result.model).toBe(M3_MODEL);
    expect(result.usage).toEqual({ prompt_tokens: 4, total_tokens: 4 });
    expect(calls).toHaveLength(1);
  });

  it("forwards a string[] input to the client verbatim", async () => {
    const { client, calls } = makeClientStub([SAMPLE_EMBEDDING_RESPONSE]);
    await handleEmbed(
      client,
      { input: ["hello", "world"] },
      { enabled: true },
    );
    expect(calls[0]!.input).toEqual(["hello", "world"]);
  });

  it("forwards an explicit model override", async () => {
    const { client, calls } = makeClientStub([SAMPLE_EMBEDDING_RESPONSE]);
    await handleEmbed(
      client,
      { input: "hi", model: "minimax-embed-v2" },
      { enabled: true },
    );
    expect(calls[0]!.model).toBe("minimax-embed-v2");
  });

  it("defaults model to M3_MODEL when no override is supplied", async () => {
    const { client, calls } = makeClientStub([SAMPLE_EMBEDDING_RESPONSE]);
    await handleEmbed(client, { input: "hi" }, { enabled: true });
    expect(calls[0]!.model).toBe(M3_MODEL);
  });

  it("forwards the optional `user` field when supplied", async () => {
    const { client, calls } = makeClientStub([SAMPLE_EMBEDDING_RESPONSE]);
    await handleEmbed(
      client,
      { input: "hi", user: "user-1" },
      { enabled: true },
    );
    expect(calls[0]!.user).toBe("user-1");
  });

  it("omits the optional `user` field when not supplied", async () => {
    const { client, calls } = makeClientStub([SAMPLE_EMBEDDING_RESPONSE]);
    await handleEmbed(client, { input: "hi" }, { enabled: true });
    expect(calls[0]!.user).toBeUndefined();
  });

  it("passes through AuthenticationRequired (401) from the client", async () => {
    const { client } = makeClientStub([
      new McpError(
        ErrorCode.InvalidRequest,
        "missing API key",
        {
          category: ErrorCategory.AuthenticationRequired,
          upstreamStatus: 401,
          message: "missing API key",
        } satisfies ErrorData,
      ),
    ]);
    const err = (await captureAsync(() =>
      handleEmbed(client, { input: "hi" }, { enabled: true }),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.AuthenticationRequired);
    expect(data.upstreamStatus).toBe(401);
  });

  it("passes through UpstreamError (5xx) from the client", async () => {
    const { client } = makeClientStub([
      new McpError(
        ErrorCode.InternalError,
        "upstream 5xx",
        {
          category: ErrorCategory.UpstreamError,
          upstreamStatus: 503,
          message: "upstream 5xx",
        } satisfies ErrorData,
      ),
    ]);
    const err = (await captureAsync(() =>
      handleEmbed(client, { input: "hi" }, { enabled: true }),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
  });
});

// --- Tests: disabled path --------------------------------------------------

describe("handleEmbed — disabled path", () => {
  it("throws EmbeddingDisabledError (InvalidRequest McpError) when enabled=false", async () => {
    const { client } = makeClientStub([SAMPLE_EMBEDDING_RESPONSE]);
    const err = (await captureAsync(() =>
      handleEmbed(client, { input: "hi" }, { enabled: false }),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(err).toBeInstanceOf(McpError);
    expect(data.category).toBe(ErrorCategory.InvalidRequest);
    expect(err.message).toMatch(/MINIMAX_EMBEDDING_ENABLED/);
  });

  it("does not call the client when enabled=false", async () => {
    const { client, calls } = makeClientStub([SAMPLE_EMBEDDING_RESPONSE]);
    await captureAsync(() =>
      handleEmbed(client, { input: "hi" }, { enabled: false }),
    );
    expect(calls).toHaveLength(0);
  });

  it("EmbeddingDisabledError has the canonical name", () => {
    const e = new EmbeddingDisabledError();
    expect(e.name).toBe("EmbeddingDisabledError");
    expect(e.message).toMatch(/MINIMAX_EMBEDDING_ENABLED/);
  });
});

// --- Tests: server-side registration (gated) ------------------------------

describe("server registration of minimax_embed", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = undefined;
    }
  });

  it("registers the tool when MINIMAX_EMBEDDING_ENABLED=true", async () => {
    const pair = await connectClientToServer(true);
    cleanup = pair.cleanup;
    const result = await pair.client.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).toContain(EMBED_TOOL_NAME);
    // Five tools total: chat, complete, tool_call, count_tokens, embed.
    expect(names).toHaveLength(5);
  });

  it("does NOT register the tool when MINIMAX_EMBEDDING_ENABLED=false", async () => {
    const pair = await connectClientToServer(false);
    cleanup = pair.cleanup;
    const result = await pair.client.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).not.toContain(EMBED_TOOL_NAME);
    // Four tools total: chat, complete, tool_call, count_tokens.
    expect(names).toHaveLength(4);
  });
});

// --- Tests: schema ---------------------------------------------------------

describe("EMBED_INPUT_SCHEMA", () => {
  it("accepts a single non-empty string", () => {
    const parsed = EMBED_INPUT_SCHEMA.parse({ input: "hello" });
    expect(parsed.input).toBe("hello");
  });

  it("accepts a non-empty string array", () => {
    const parsed = EMBED_INPUT_SCHEMA.parse({ input: ["a", "b", "c"] });
    expect(parsed.input).toEqual(["a", "b", "c"]);
  });

  it("accepts an optional model override", () => {
    const parsed = EMBED_INPUT_SCHEMA.parse({
      input: "hi",
      model: "minimax-embed-v2",
    });
    expect(parsed.model).toBe("minimax-embed-v2");
  });

  it("rejects an empty string input", () => {
    const result = EMBED_INPUT_SCHEMA.safeParse({ input: "" });
    expect(result.success).toBe(false);
  });

  it("rejects an empty string array", () => {
    const result = EMBED_INPUT_SCHEMA.safeParse({ input: [] });
    expect(result.success).toBe(false);
  });

  it("rejects a string array with an empty entry", () => {
    const result = EMBED_INPUT_SCHEMA.safeParse({ input: ["a", ""] });
    expect(result.success).toBe(false);
  });

  it("rejects a non-string non-array input", () => {
    const result = EMBED_INPUT_SCHEMA.safeParse({ input: 42 });
    expect(result.success).toBe(false);
  });

  it("rejects missing input", () => {
    const result = EMBED_INPUT_SCHEMA.safeParse({});
    expect(result.success).toBe(false);
  });
});

// --- Tests: handleEmbed missing data ---------------------------------------

describe("handleEmbed — malformed upstream", () => {
  it("throws InvalidRequest when the upstream returns no data", async () => {
    const emptyResponse: EmbeddingsResponse = {
      object: "list",
      data: [],
      model: M3_MODEL,
      usage: { prompt_tokens: 0, total_tokens: 0 },
    };
    const { client } = makeClientStub([emptyResponse]);
    const err = (await captureAsync(() =>
      handleEmbed(client, { input: "hi" }, { enabled: true }),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.InvalidRequest);
    expect(err.message).toMatch(/no data/);
  });
});

// --- Sanity: SERVER_NAME didn't change ------------------------------------

describe("sanity", () => {
  it("the server's exposed name is unchanged", () => {
    expect(SERVER_NAME).toBe("minimax-llm-mcp");
  });
});
