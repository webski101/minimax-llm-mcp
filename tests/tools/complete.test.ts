import { describe, expect, it, vi } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  COMPLETE_INPUT_SCHEMA,
  handleComplete,
  type CompleteInput,
} from "../../src/tools/complete.js";
import {
  M3_MODEL,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type MiniMaxClient,
} from "../../src/client.js";
import { ErrorCategory, type ErrorData } from "../../src/errors.js";

// --- Test helpers ---------------------------------------------------------

/**
 * Build a `MiniMaxClient` stub whose `chatCompletion` method records
 * its calls and returns the next response (or throws the next error)
 * from a queue. The real HTTP layer is never touched.
 */
function makeClientStub(
  outcomes: Array<ChatCompletionResponse | Error>,
): { client: MiniMaxClient; calls: ChatCompletionRequest[] } {
  const calls: ChatCompletionRequest[] = [];
  const client = {
    chatCompletion: vi.fn(
      async (
        request: ChatCompletionRequest,
        _signal?: AbortSignal,
      ): Promise<ChatCompletionResponse> => {
        calls.push(request);
        const next = outcomes.shift();
        if (next === undefined) {
          throw new Error("client.chatCompletion called more times than mocked");
        }
        if (next instanceof Error) {
          throw next;
        }
        return next;
      },
    ),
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

const SAMPLE_RESPONSE: ChatCompletionResponse = {
  id: "chatcmpl-abc",
  object: "chat.completion",
  created: 1_700_000_000,
  model: M3_MODEL,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "Once upon a time" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
};

// --- Tests ----------------------------------------------------------------

describe("handleComplete — message construction", () => {
  it("builds a single user message when no system prompt is provided", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    const input: CompleteInput = { prompt: "Tell me a story." };
    await handleComplete(client, input);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages).toEqual([
      { role: "user", content: "Tell me a story." },
    ]);
  });

  it("prepends an optional system message before the user message", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    const input: CompleteInput = {
      prompt: "Hello",
      system: "You are a helpful assistant.",
    };
    await handleComplete(client, input);
    expect(calls[0]!.messages).toEqual([
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "Hello" },
    ]);
  });

  it("always sends exactly one user message (single turn)", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    await handleComplete(client, { prompt: "test" });
    const userMessages = calls[0]!.messages.filter((m) => m.role === "user");
    expect(userMessages).toHaveLength(1);
  });

  it("does not synthesize an assistant message or other roles", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    await handleComplete(client, { prompt: "test" });
    const roles = new Set(calls[0]!.messages.map((m) => m.role));
    // Only "user" (and possibly "system") should appear.
    for (const role of roles) {
      expect(["user", "system"]).toContain(role);
    }
  });
});

describe("handleComplete — happy path", () => {
  it("returns content, finish_reason, model, and usage from the upstream", async () => {
    const { client } = makeClientStub([SAMPLE_RESPONSE]);
    const result = await handleComplete(client, { prompt: "go" });
    expect(result).toEqual({
      content: "Once upon a time",
      finish_reason: "stop",
      model: M3_MODEL,
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });
  });

  it("defaults model to MiniMax-M3", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    await handleComplete(client, { prompt: "go" });
    expect(calls[0]!.model).toBe(M3_MODEL);
  });

  it("honors an explicit model override", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    await handleComplete(client, { prompt: "go", model: "MiniMax-M3-experimental" });
    expect(calls[0]!.model).toBe("MiniMax-M3-experimental");
  });

  it("forwards optional sampling parameters to the client", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    const input: CompleteInput = {
      prompt: "go",
      temperature: 0.3,
      top_p: 0.8,
      max_tokens: 256,
      stop: ["END", "STOP"],
      presence_penalty: 0.2,
      frequency_penalty: -0.2,
      user: "user-1",
    };
    await handleComplete(client, input);
    const sent = calls[0]!;
    expect(sent.temperature).toBe(0.3);
    expect(sent.top_p).toBe(0.8);
    expect(sent.max_tokens).toBe(256);
    expect(sent.stop).toEqual(["END", "STOP"]);
    expect(sent.presence_penalty).toBe(0.2);
    expect(sent.frequency_penalty).toBe(-0.2);
    expect(sent.user).toBe("user-1");
  });

  it("omits optional fields from the request when not provided", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    await handleComplete(client, { prompt: "go" });
    const sent = calls[0]!;
    expect(sent.temperature).toBeUndefined();
    expect(sent.top_p).toBeUndefined();
    expect(sent.max_tokens).toBeUndefined();
    expect(sent.stop).toBeUndefined();
    expect(sent.presence_penalty).toBeUndefined();
    expect(sent.frequency_penalty).toBeUndefined();
    expect(sent.user).toBeUndefined();
  });
});

describe("handleComplete — error pass-through", () => {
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
      handleComplete(client, { prompt: "go" }),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.AuthenticationRequired);
    expect(data.upstreamStatus).toBe(401);
  });

  it("passes through RateLimited (429) from the client", async () => {
    const { client } = makeClientStub([
      new McpError(
        ErrorCode.InternalError,
        "rate limited",
        {
          category: ErrorCategory.RateLimited,
          upstreamStatus: 429,
          message: "rate limited",
        } satisfies ErrorData,
      ),
    ]);
    const err = (await captureAsync(() =>
      handleComplete(client, { prompt: "go" }),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.RateLimited);
    expect(data.upstreamStatus).toBe(429);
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
      handleComplete(client, { prompt: "go" }),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
    expect(data.upstreamStatus).toBe(503);
  });

  it("throws InvalidRequest when the upstream returns no choices", async () => {
    const emptyResponse: ChatCompletionResponse = {
      ...SAMPLE_RESPONSE,
      choices: [],
    };
    const { client } = makeClientStub([emptyResponse]);
    const err = (await captureAsync(() =>
      handleComplete(client, { prompt: "go" }),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.InvalidRequest);
  });
});

describe("COMPLETE_INPUT_SCHEMA", () => {
  it("accepts the minimal valid input (prompt only)", () => {
    const parsed = COMPLETE_INPUT_SCHEMA.parse({ prompt: "hi" });
    expect(parsed.prompt).toBe("hi");
    expect(parsed.model).toBe(M3_MODEL);
  });

  it("rejects an empty prompt", () => {
    const result = COMPLETE_INPUT_SCHEMA.safeParse({ prompt: "" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(/prompt/);
    }
  });

  it("rejects a missing prompt", () => {
    const result = COMPLETE_INPUT_SCHEMA.safeParse({});
    expect(result.success).toBe(false);
  });

  it("rejects max_tokens above 1,000,000 with a clear message", () => {
    const result = COMPLETE_INPUT_SCHEMA.safeParse({
      prompt: "hi",
      max_tokens: 1_000_001,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues[0];
      expect(issue?.path).toEqual(["max_tokens"]);
      expect(issue?.message).toMatch(/<= 1000000/);
    }
  });

  it("accepts max_tokens exactly equal to the cap", () => {
    const parsed = COMPLETE_INPUT_SCHEMA.parse({
      prompt: "hi",
      max_tokens: 1_000_000,
    });
    expect(parsed.max_tokens).toBe(1_000_000);
  });

  it("rejects non-positive max_tokens", () => {
    for (const v of [0, -1, 1.5]) {
      const result = COMPLETE_INPUT_SCHEMA.safeParse({
        prompt: "hi",
        max_tokens: v,
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects out-of-range temperature", () => {
    for (const v of [-0.1, 2.1, 5]) {
      const result = COMPLETE_INPUT_SCHEMA.safeParse({
        prompt: "hi",
        temperature: v,
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects out-of-range top_p", () => {
    for (const v of [-0.1, 1.1]) {
      const result = COMPLETE_INPUT_SCHEMA.safeParse({
        prompt: "hi",
        top_p: v,
      });
      expect(result.success).toBe(false);
    }
  });

  it("accepts a stop field as either a string or an array of strings", () => {
    expect(
      COMPLETE_INPUT_SCHEMA.parse({ prompt: "hi", stop: "STOP" }).stop,
    ).toBe("STOP");
    expect(
      COMPLETE_INPUT_SCHEMA.parse({ prompt: "hi", stop: ["A", "B"] }).stop,
    ).toEqual(["A", "B"]);
  });

  it("rejects an empty model string", () => {
    const result = COMPLETE_INPUT_SCHEMA.safeParse({ prompt: "hi", model: "" });
    expect(result.success).toBe(false);
  });
});

describe("handleComplete — non-streaming contract", () => {
  it("does not set stream=true on the request sent to the client", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    await handleComplete(client, { prompt: "go" });
    // The complete tool's contract is non-streaming; stream must not
    // be `true`. (handleChat already guarantees this; this test pins
    // the complete->chat delegation path.)
    expect(calls[0]!.stream).not.toBe(true);
  });
});
