import { describe, expect, it, vi } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  CHAT_INPUT_SCHEMA,
  MAX_ALLOWED_MAX_TOKENS,
  handleChat,
  type ChatInput,
} from "../../src/tools/chat.js";
import {
  M3_MODEL,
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

const SAMPLE_INPUT: ChatInput = {
  model: M3_MODEL,
  messages: [{ role: "user", content: "Hello" }],
};

const SAMPLE_RESPONSE: ChatCompletionResponse = {
  id: "chatcmpl-abc",
  object: "chat.completion",
  created: 1_700_000_000,
  model: M3_MODEL,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "Hello, world!" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
};

// --- Tests ----------------------------------------------------------------

describe("handleChat — happy path", () => {
  it("returns content, finish_reason, model, and usage from the first choice", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    const result = await handleChat(client, SAMPLE_INPUT);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe(M3_MODEL);
    expect(calls[0]!.messages).toEqual(SAMPLE_INPUT.messages);
    expect(result).toEqual({
      content: "Hello, world!",
      finish_reason: "stop",
      model: M3_MODEL,
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    });
  });

  it("forwards optional sampling parameters to the client", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    const input: ChatInput = {
      model: M3_MODEL,
      messages: [{ role: "user", content: "Hi" }],
      temperature: 0.7,
      top_p: 0.9,
      n: 2,
      max_tokens: 512,
      stop: ["bye", "goodbye"],
      presence_penalty: 0.1,
      frequency_penalty: -0.1,
      user: "user-123",
    };
    await handleChat(client, input);
    const sent = calls[0]!;
    expect(sent.temperature).toBe(0.7);
    expect(sent.top_p).toBe(0.9);
    expect(sent.n).toBe(2);
    expect(sent.max_tokens).toBe(512);
    expect(sent.stop).toEqual(["bye", "goodbye"]);
    expect(sent.presence_penalty).toBe(0.1);
    expect(sent.frequency_penalty).toBe(-0.1);
    expect(sent.user).toBe("user-123");
  });

  it("omits optional fields from the client request when not provided", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    await handleChat(client, SAMPLE_INPUT);
    const sent = calls[0]!;
    expect(sent.temperature).toBeUndefined();
    expect(sent.top_p).toBeUndefined();
    expect(sent.n).toBeUndefined();
    expect(sent.max_tokens).toBeUndefined();
    expect(sent.stop).toBeUndefined();
    expect(sent.presence_penalty).toBeUndefined();
    expect(sent.frequency_penalty).toBeUndefined();
    expect(sent.user).toBeUndefined();
  });

  it("returns usage=undefined when the upstream omits it", async () => {
    const response: ChatCompletionResponse = {
      ...SAMPLE_RESPONSE,
      usage: undefined,
    };
    const { client } = makeClientStub([response]);
    const result = await handleChat(client, SAMPLE_INPUT);
    expect(result.usage).toBeUndefined();
  });
});

describe("handleChat — error handling", () => {
  it("throws InvalidRequest when the response has no choices", async () => {
    const emptyResponse: ChatCompletionResponse = {
      ...SAMPLE_RESPONSE,
      choices: [],
    };
    const { client } = makeClientStub([emptyResponse]);
    const err = (await captureAsync(() =>
      handleChat(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.InvalidRequest);
    expect(err.code).toBe(ErrorCode.InvalidRequest);
    expect(err.message).toMatch(/no choices/);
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
      handleChat(client, SAMPLE_INPUT),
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
      handleChat(client, SAMPLE_INPUT),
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
      handleChat(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
    expect(data.upstreamStatus).toBe(503);
  });
});

describe("CHAT_INPUT_SCHEMA", () => {
  it("accepts the minimal valid input (model + messages)", () => {
    const parsed = CHAT_INPUT_SCHEMA.parse(SAMPLE_INPUT);
    expect(parsed.model).toBe(M3_MODEL);
    expect(parsed.messages).toHaveLength(1);
  });

  it("defaults model to MiniMax-M3 when omitted", () => {
    const parsed = CHAT_INPUT_SCHEMA.parse({
      messages: [{ role: "user", content: "hi" }],
    });
    expect(parsed.model).toBe(M3_MODEL);
  });

  it("rejects an empty messages array", () => {
    const result = CHAT_INPUT_SCHEMA.safeParse({
      model: M3_MODEL,
      messages: [],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(/at least one/);
    }
  });

  it("rejects max_tokens > 1,000,000 with an InvalidRequest-shaped error", () => {
    const result = CHAT_INPUT_SCHEMA.safeParse({
      model: M3_MODEL,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: MAX_ALLOWED_MAX_TOKENS + 1,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues[0];
      expect(issue?.path).toEqual(["max_tokens"]);
      expect(issue?.message).toMatch(/<= 1000000/);
    }
  });

  it("accepts max_tokens exactly equal to the cap", () => {
    const parsed = CHAT_INPUT_SCHEMA.parse({
      model: M3_MODEL,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: MAX_ALLOWED_MAX_TOKENS,
    });
    expect(parsed.max_tokens).toBe(MAX_ALLOWED_MAX_TOKENS);
  });

  it("rejects non-positive max_tokens", () => {
    for (const v of [0, -1, 1.5]) {
      const result = CHAT_INPUT_SCHEMA.safeParse({
        model: M3_MODEL,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: v,
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects out-of-range temperature", () => {
    for (const v of [-0.1, 2.1, 5]) {
      const result = CHAT_INPUT_SCHEMA.safeParse({
        model: M3_MODEL,
        messages: [{ role: "user", content: "hi" }],
        temperature: v,
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects out-of-range top_p", () => {
    for (const v of [-0.1, 1.1]) {
      const result = CHAT_INPUT_SCHEMA.safeParse({
        model: M3_MODEL,
        messages: [{ role: "user", content: "hi" }],
        top_p: v,
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects unknown role values", () => {
    const result = CHAT_INPUT_SCHEMA.safeParse({
      model: M3_MODEL,
      messages: [{ role: "bogus", content: "hi" }],
    });
    expect(result.success).toBe(false);
  });

  it("accepts all known role values", () => {
    for (const role of ["system", "user", "assistant", "tool", "function"]) {
      const result = CHAT_INPUT_SCHEMA.safeParse({
        model: M3_MODEL,
        messages: [{ role, content: "hi" }],
      });
      expect(result.success).toBe(true);
    }
  });

  it("accepts a stop field as either a string or array of strings", () => {
    const asString = CHAT_INPUT_SCHEMA.parse({
      model: M3_MODEL,
      messages: [{ role: "user", content: "hi" }],
      stop: "STOP",
    });
    expect(asString.stop).toBe("STOP");

    const asArray = CHAT_INPUT_SCHEMA.parse({
      model: M3_MODEL,
      messages: [{ role: "user", content: "hi" }],
      stop: ["A", "B"],
    });
    expect(asArray.stop).toEqual(["A", "B"]);
  });
});

describe("handleChat — non-streaming contract", () => {
  it("does not set stream=true on the request (non-streaming only)", async () => {
    const { client, calls } = makeClientStub([SAMPLE_RESPONSE]);
    await handleChat(client, SAMPLE_INPUT);
    // The chat tool's contract is non-streaming; the field is undefined
    // or `false` but never `true`. Pinning the absence of `stream: true`
    // is what guards the "non-streaming mode only" requirement.
    expect(calls[0]!.stream).not.toBe(true);
  });
});
