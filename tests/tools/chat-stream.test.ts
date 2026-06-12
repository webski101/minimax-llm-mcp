import { describe, expect, it, vi } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  CHAT_INPUT_SCHEMA,
  handleChatStream,
  type ChatInput,
} from "../../src/tools/chat.js";
import {
  M3_MODEL,
  type ChatCompletionRequest,
  type MiniMaxClient,
} from "../../src/client.js";
import { ErrorCategory, type ErrorData } from "../../src/errors.js";

// --- Test helpers ---------------------------------------------------------

/**
 * Build a `MiniMaxClient` stub whose `streamChatCompletion` method
 * returns a `Response` whose body is a `ReadableStream<Uint8Array>`
 * that yields the given UTF-8 chunks in order. The real HTTP layer
 * is never touched.
 */
function makeStreamingClient(
  bodyChunks: string[],
  options: {
    status?: number;
    statusText?: string;
    headers?: Record<string, string>;
  } = {},
): { client: MiniMaxClient; sent: ChatCompletionRequest[] } {
  const sent: ChatCompletionRequest[] = [];
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of bodyChunks) {
        controller.enqueue(enc.encode(chunk));
      }
      controller.close();
    },
  });
  const response = new Response(stream, {
    status: options.status ?? 200,
    statusText: options.statusText ?? "OK",
    headers: new Headers({
      "Content-Type": "text/event-stream",
      ...(options.headers ?? {}),
    }),
  });
  const client = {
    streamChatCompletion: vi.fn(
      async (
        request: ChatCompletionRequest,
        _signal?: AbortSignal,
      ): Promise<Response> => {
        sent.push(request);
        return response;
      },
    ),
    // Non-streaming method should not be called by handleChatStream.
    chatCompletion: vi.fn(),
  } as unknown as MiniMaxClient;
  return { client, sent };
}

/**
 * Same as `makeStreamingClient`, but accepts raw `Uint8Array` chunks
 * so the test can deliberately split a multi-byte UTF-8 sequence
 * across chunks without re-encoding.
 */
function makeStreamingClientBytes(
  bodyChunks: Uint8Array[],
  options: {
    status?: number;
    statusText?: string;
    headers?: Record<string, string>;
  } = {},
): { client: MiniMaxClient; sent: ChatCompletionRequest[] } {
  const sent: ChatCompletionRequest[] = [];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of bodyChunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  const response = new Response(stream, {
    status: options.status ?? 200,
    statusText: options.statusText ?? "OK",
    headers: new Headers({
      "Content-Type": "text/event-stream",
      ...(options.headers ?? {}),
    }),
  });
  const client = {
    streamChatCompletion: vi.fn(
      async (
        request: ChatCompletionRequest,
        _signal?: AbortSignal,
      ): Promise<Response> => {
        sent.push(request);
        return response;
      },
    ),
    chatCompletion: vi.fn(),
  } as unknown as MiniMaxClient;
  return { client, sent };
}

/** A single OpenAI-style streaming chunk payload. */
function chunk(
  content: string,
  extra: Partial<{
    role: string;
    finish_reason: string | null;
  }> = {},
): string {
  const delta: Record<string, string> = {};
  if (extra.role) delta.role = extra.role;
  if (content.length > 0) delta.content = content;
  return JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: M3_MODEL,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: extra.finish_reason ?? null,
      },
    ],
  });
}

async function captureAsync(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected fn to throw");
}

const SAMPLE_INPUT: ChatInput = {
  model: M3_MODEL,
  messages: [{ role: "user", content: "Hello" }],
};

// --- Tests ----------------------------------------------------------------

describe("handleChatStream — SSE accumulation", () => {
  it("concatenates delta.content from multiple events into one string", async () => {
    const { client } = makeStreamingClient([
      `data: ${chunk("Hello")}\n\n`,
      `data: ${chunk(", ")}\n\n`,
      `data: ${chunk("world!")}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.content).toBe("Hello, world!");
  });

  it("captures the model name from a chunk", async () => {
    const { client } = makeStreamingClient([
      `data: ${chunk("hi")}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.model).toBe(M3_MODEL);
  });

  it("captures finish_reason from the final chunk", async () => {
    const { client } = makeStreamingClient([
      `data: ${chunk("a")}\n\n`,
      `data: ${chunk("b", { finish_reason: "stop" })}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.finish_reason).toBe("stop");
  });

  it("captures usage from any chunk that includes it", async () => {
    const usageEvent = JSON.stringify({
      id: "chatcmpl-1",
      model: M3_MODEL,
      choices: [{ index: 0, delta: {}, finish_reason: null }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    });
    const { client } = makeStreamingClient([
      `data: ${chunk("hi")}\n\n`,
      `data: ${usageEvent}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.usage).toEqual({
      prompt_tokens: 5,
      completion_tokens: 7,
      total_tokens: 12,
    });
  });

  it("invokes onDelta for each non-empty delta in arrival order", async () => {
    const { client } = makeStreamingClient([
      `data: ${chunk("Hello")}\n\n`,
      `data: ${chunk(", ")}\n\n`,
      `data: ${chunk("world!")}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const deltas: string[] = [];
    const result = await handleChatStream(client, SAMPLE_INPUT, {
      onDelta: (d) => deltas.push(d),
    });
    expect(deltas).toEqual(["Hello", ", ", "world!"]);
    expect(result.content).toBe("Hello, world!");
  });

  it("does not invoke onDelta for empty deltas", async () => {
    const { client } = makeStreamingClient([
      `data: ${chunk("")}\n\n`, // empty content
      `data: ${chunk("ok")}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const deltas: string[] = [];
    await handleChatStream(client, SAMPLE_INPUT, {
      onDelta: (d) => deltas.push(d),
    });
    expect(deltas).toEqual(["ok"]);
  });
});

describe("handleChatStream — parser robustness", () => {
  it("reassembles events that span multiple chunk reads", async () => {
    // Deliberately split a single SSE event across two byte chunks
    // to exercise the internal buffer.
    const payload = JSON.stringify({
      id: "chatcmpl-1",
      model: M3_MODEL,
      choices: [
        { index: 0, delta: { content: "Hello, world!" }, finish_reason: null },
      ],
    });
    const part1 = `data: ${payload}`.slice(0, 14);
    const part2 = `data: ${payload}`.slice(14) + "\n\ndata: [DONE]\n\n";
    // Sanity check: the two halves concatenate back to the full event.
    expect(part1 + part2).toBe(`data: ${payload}\n\ndata: [DONE]\n\n`);
    const { client } = makeStreamingClient([part1, part2]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.content).toBe("Hello, world!");
  });

  it("reassembles multi-byte UTF-8 sequences that span chunks", async () => {
    // "é" is two bytes (0xC3 0xA9). We cut the full SSE event bytes
    // mid-UTF-8-character so the two `Uint8Array` chunks each hold
    // an incomplete code point. The decoder (with `stream: true`)
    // must reassemble the multi-byte sequence correctly.
    const fullEvent = `data: ${chunk("café")}\n\ndata: [DONE]\n\n`;
    const fullBytes = new TextEncoder().encode(fullEvent);
    // Pick a cut point that lands inside a multi-byte char. The byte
    // immediately before "\n\n" is the closing `"` of the JSON, but
    // a more interesting cut is in the middle of the "é" in "café".
    // Search for the "é" byte sequence (0xC3 0xA9) inside `fullBytes`
    // and cut between the two bytes.
    const e0 = fullBytes.indexOf(0xc3);
    const cut = e0 + 1; // splits between 0xC3 and 0xA9
    expect(cut).toBeGreaterThan(0);
    const part1 = fullBytes.slice(0, cut);
    const part2 = fullBytes.slice(cut);
    const { client } = makeStreamingClientBytes([part1, part2]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.content).toBe("café");
  });

  it("skips malformed JSON lines without aborting the stream", async () => {
    const { client } = makeStreamingClient([
      `data: not-valid-json\n\n`,
      `data: ${chunk("ok")}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.content).toBe("ok");
  });

  it("returns the accumulated content when the stream closes without [DONE]", async () => {
    // Some upstreams end the body without the sentinel.
    const { client } = makeStreamingClient([`data: ${chunk("partial")}\n\n`]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.content).toBe("partial");
  });

  it("skips events that contain no data: lines (SSE comment events)", async () => {
    // SSE comment lines start with `:`. They delimit events that have
    // no `data:` payload. The parser must tolerate them and continue.
    const { client } = makeStreamingClient([
      `: this is a comment line, ignored by the parser\n\n`,
      `data: ${chunk("after-comment")}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.content).toBe("after-comment");
  });

  it("processes data lines that appear before [DONE] in the same event", async () => {
    // Pathological but legal: a single SSE event that contains both a
    // data line and the sentinel on the next line.
    const { client } = makeStreamingClient([
      `data: ${chunk("a")}\ndata: [DONE]\n\n`,
    ]);
    const result = await handleChatStream(client, SAMPLE_INPUT);
    expect(result.content).toBe("a");
  });

  it("throws InvalidRequest when the stream contains no choices at all", async () => {
    const noChoices = JSON.stringify({
      id: "chatcmpl-1",
      model: M3_MODEL,
      choices: [],
    });
    const { client } = makeStreamingClient([
      `data: ${noChoices}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const err = (await captureAsync(() =>
      handleChatStream(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.InvalidRequest);
    expect(err.message).toMatch(/no choices/);
  });

  it("throws InvalidRequest when the response body is null", async () => {
    const sent: ChatCompletionRequest[] = [];
    const client = {
      streamChatCompletion: vi.fn(async () => {
        // A 200 response with a null body is a degenerate but possible
        // shape; treat it as InvalidRequest.
        return new Response(null, { status: 200 });
      }),
      chatCompletion: vi.fn(),
    } as unknown as MiniMaxClient;
    void sent;
    const err = (await captureAsync(() =>
      handleChatStream(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.InvalidRequest);
  });
});

describe("handleChatStream — error pass-through", () => {
  it("passes through 401 from the client as AuthenticationRequired", async () => {
    const client = {
      streamChatCompletion: vi.fn(async () => {
        throw new McpError(
          ErrorCode.InvalidRequest,
          "missing API key",
          {
            category: ErrorCategory.AuthenticationRequired,
            upstreamStatus: 401,
            message: "missing API key",
          } satisfies ErrorData,
        );
      }),
      chatCompletion: vi.fn(),
    } as unknown as MiniMaxClient;
    const err = (await captureAsync(() =>
      handleChatStream(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.AuthenticationRequired);
    expect(data.upstreamStatus).toBe(401);
  });

  it("passes through 429 from the client as RateLimited", async () => {
    const client = {
      streamChatCompletion: vi.fn(async () => {
        throw new McpError(
          ErrorCode.InternalError,
          "rate limited",
          {
            category: ErrorCategory.RateLimited,
            upstreamStatus: 429,
            message: "rate limited",
          } satisfies ErrorData,
        );
      }),
      chatCompletion: vi.fn(),
    } as unknown as MiniMaxClient;
    const err = (await captureAsync(() =>
      handleChatStream(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.RateLimited);
  });

  it("passes through 5xx from the client as UpstreamError", async () => {
    const client = {
      streamChatCompletion: vi.fn(async () => {
        throw new McpError(
          ErrorCode.InternalError,
          "upstream 5xx",
          {
            category: ErrorCategory.UpstreamError,
            upstreamStatus: 503,
            message: "upstream 5xx",
          } satisfies ErrorData,
        );
      }),
      chatCompletion: vi.fn(),
    } as unknown as MiniMaxClient;
    const err = (await captureAsync(() =>
      handleChatStream(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
  });
});

describe("handleChatStream — request shape", () => {
  it("always sets stream: true on the request sent to the client", async () => {
    const { client, sent } = makeStreamingClient([
      `data: ${chunk("ok")}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    await handleChatStream(client, SAMPLE_INPUT);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.stream).toBe(true);
  });

  it("forwards model and messages to the client", async () => {
    const { client, sent } = makeStreamingClient([
      `data: ${chunk("ok")}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    const input: ChatInput = {
      model: M3_MODEL,
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: "Hi" },
      ],
      temperature: 0.5,
    };
    await handleChatStream(client, input);
    const req = sent[0]!;
    expect(req.model).toBe(M3_MODEL);
    expect(req.messages).toEqual(input.messages);
    expect(req.temperature).toBe(0.5);
  });

  it("validates input via CHAT_INPUT_SCHEMA before sending", async () => {
    const { client, sent } = makeStreamingClient([]);
    const err = (await captureAsync(() =>
      handleChatStream(client, {
        model: M3_MODEL,
        messages: [], // empty messages
      } as ChatInput),
    )) as Error;
    expect(err).toBeDefined();
    expect(sent).toHaveLength(0); // client was never called
  });
});

describe("handleChatStream — schema compatibility", () => {
  it("accepts the same input shape as the non-streaming handler", () => {
    const parsed = CHAT_INPUT_SCHEMA.parse(SAMPLE_INPUT);
    expect(parsed).toEqual(SAMPLE_INPUT);
  });
});
