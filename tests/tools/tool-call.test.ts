import { describe, expect, it, vi } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  TOOL_CALL_INPUT_SCHEMA,
  handleToolCall,
  type ToolCallInput,
} from "../../src/tools/tool-call.js";
import {
  M3_MODEL,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type MiniMaxClient,
  type ToolCall,
} from "../../src/client.js";
import { ErrorCategory, type ErrorData } from "../../src/errors.js";

// --- Test fixtures ---------------------------------------------------------

/** A canonical OpenAI-style tool definition. */
const SAMPLE_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a location.",
    parameters: {
      type: "object",
      properties: {
        location: { type: "string" },
        unit: { type: "string", enum: ["celsius", "fahrenheit"] },
      },
      required: ["location"],
    },
  },
};

/** A second tool definition, to verify the array is forwarded verbatim. */
const SAMPLE_TOOL_2 = {
  type: "function",
  function: {
    name: "send_email",
    description: "Send an email to a recipient.",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["to", "subject", "body"],
    },
  },
};

/** A canonical upstream `tool_call` object. */
const SAMPLE_TOOL_CALL: ToolCall = {
  id: "call_abc123",
  type: "function",
  function: {
    name: "get_weather",
    arguments: JSON.stringify({ location: "San Francisco", unit: "celsius" }),
  },
};

/** A canonical upstream `tool_call` object — second call. */
const SAMPLE_TOOL_CALL_2: ToolCall = {
  id: "call_def456",
  type: "function",
  function: {
    name: "send_email",
    arguments: JSON.stringify({ to: "x@example.com", subject: "Hi", body: "yo" }),
  },
};

// --- Test helpers ---------------------------------------------------------

/**
 * Build a `MiniMaxClient` stub whose `chatCompletion` method records
 * its calls and returns the next response (or throws the next error)
 * from a queue.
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

const SAMPLE_INPUT: ToolCallInput = {
  tools: [SAMPLE_TOOL],
  messages: [{ role: "user", content: "What's the weather in SF?" }],
};

// --- Tests ----------------------------------------------------------------

describe("handleToolCall — verbatim passthrough", () => {
  it("forwards the `tools` array verbatim (no re-shaping)", async () => {
    const { client, calls } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    await handleToolCall(client, SAMPLE_INPUT);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tools).toEqual([SAMPLE_TOOL]);
  });

  it("forwards multiple tool definitions in the array", async () => {
    const { client, calls } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    await handleToolCall(client, {
      tools: [SAMPLE_TOOL, SAMPLE_TOOL_2],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(calls[0]!.tools).toEqual([SAMPLE_TOOL, SAMPLE_TOOL_2]);
  });

  it("forwards `tool_choice: 'auto'` as a string", async () => {
    const { client, calls } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    await handleToolCall(client, {
      ...SAMPLE_INPUT,
      tool_choice: "auto",
    });
    expect(calls[0]!.tool_choice).toBe("auto");
  });

  it("forwards `tool_choice: 'none'` as a string", async () => {
    const { client, calls } = makeClientStub([
      toolCallsResponse([], "stop"),
    ]);
    await handleToolCall(client, {
      ...SAMPLE_INPUT,
      tool_choice: "none",
    });
    expect(calls[0]!.tool_choice).toBe("none");
  });

  it("forwards `tool_choice` as an object (specific function)", async () => {
    const { client, calls } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    const choice = {
      type: "function",
      function: { name: "get_weather" },
    };
    await handleToolCall(client, {
      ...SAMPLE_INPUT,
      tool_choice: choice,
    });
    expect(calls[0]!.tool_choice).toEqual(choice);
  });

  it("omits `tool_choice` from the request when not provided", async () => {
    const { client, calls } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    await handleToolCall(client, SAMPLE_INPUT);
    expect(calls[0]!.tool_choice).toBeUndefined();
  });

  it("preserves extra fields on a tool definition (forwarded verbatim)", async () => {
    // Upstream M3 might extend the OpenAI shape with extra fields
    // (e.g. strict, custom metadata). We must not strip or transform.
    const extendedTool = {
      ...SAMPLE_TOOL,
      function: {
        ...SAMPLE_TOOL.function,
        strict: true,
        x_metadata: { vendor: "minimax", version: 1 },
      },
    };
    const { client, calls } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    await handleToolCall(client, {
      tools: [extendedTool],
      messages: [{ role: "user", content: "x" }],
    });
    expect(calls[0]!.tools).toEqual([extendedTool]);
  });
});

describe("handleToolCall — happy path with tool_calls", () => {
  it("returns content, finish_reason, model, and tool_calls", async () => {
    const { client } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    const result = await handleToolCall(client, SAMPLE_INPUT);
    expect(result.content).toBe("");
    expect(result.finish_reason).toBe("tool_calls");
    expect(result.model).toBe(M3_MODEL);
    expect(result.tool_calls).toEqual([SAMPLE_TOOL_CALL]);
  });

  it("returns multiple tool_calls as an array", async () => {
    const { client } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL, SAMPLE_TOOL_CALL_2], "tool_calls"),
    ]);
    const result = await handleToolCall(client, SAMPLE_INPUT);
    expect(result.tool_calls).toEqual([SAMPLE_TOOL_CALL, SAMPLE_TOOL_CALL_2]);
  });

  it("preserves the upstream `arguments` field as a JSON-encoded string", async () => {
    const { client } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    const result = await handleToolCall(client, SAMPLE_INPUT);
    const call = result.tool_calls![0]!;
    expect(call.function.arguments).toBe(SAMPLE_TOOL_CALL.function.arguments);
    // The arguments are a string, not a parsed object — callers
    // decide when to JSON.parse them.
    expect(typeof call.function.arguments).toBe("string");
  });
});

describe("handleToolCall — structured payload (tool_calls finish_reason)", () => {
  it("builds a tool_call_payload when finish_reason is 'tool_calls'", async () => {
    const { client } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    const result = await handleToolCall(client, SAMPLE_INPUT);
    expect(result.tool_call_payload).toBeDefined();
    expect(result.tool_call_payload).toEqual({
      content: "",
      finish_reason: "tool_calls",
      model: M3_MODEL,
      tool_calls: [SAMPLE_TOOL_CALL],
    });
  });

  it("does NOT build a tool_call_payload when finish_reason is 'stop'", async () => {
    const textResponse: ChatCompletionResponse = {
      id: "chatcmpl-abc",
      object: "chat.completion",
      created: 1_700_000_000,
      model: M3_MODEL,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "The weather in SF is 65°F.",
            tool_calls: [
              {
                id: "call_abc",
                type: "function",
                function: { name: "get_weather", arguments: "{}" },
              },
            ],
          },
          finish_reason: "stop",
        },
      ],
    };
    const { client } = makeClientStub([textResponse]);
    const result = await handleToolCall(client, SAMPLE_INPUT);
    expect(result.finish_reason).toBe("stop");
    expect(result.tool_calls).toEqual([
      {
        id: "call_abc",
        type: "function",
        function: { name: "get_weather", arguments: "{}" },
      },
    ]);
    // Even though tool_calls is present, finish_reason is "stop",
    // so the structured payload is NOT set (per AC-6: the
    // JSON block is only set on finish_reason === "tool_calls").
    expect(result.tool_call_payload).toBeUndefined();
  });

  it("does NOT build a tool_call_payload when tool_calls is empty", async () => {
    const { client } = makeClientStub([
      toolCallsResponse([], "tool_calls"),
    ]);
    const result = await handleToolCall(client, SAMPLE_INPUT);
    expect(result.tool_calls).toBeUndefined();
    expect(result.tool_call_payload).toBeUndefined();
  });

  it("includes the text content (when present) in the structured payload", async () => {
    const textAndToolCalls: ChatCompletionResponse = {
      id: "chatcmpl-abc",
      object: "chat.completion",
      created: 1_700_000_000,
      model: M3_MODEL,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "Calling the weather tool now.",
            tool_calls: [SAMPLE_TOOL_CALL],
          },
          finish_reason: "tool_calls",
        },
      ],
    };
    const { client } = makeClientStub([textAndToolCalls]);
    const result = await handleToolCall(client, SAMPLE_INPUT);
    expect(result.tool_call_payload).toEqual({
      content: "Calling the weather tool now.",
      finish_reason: "tool_calls",
      model: M3_MODEL,
      tool_calls: [SAMPLE_TOOL_CALL],
    });
  });
});

describe("handleToolCall — error pass-through", () => {
  it("passes through AuthenticationRequired (401)", async () => {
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
      handleToolCall(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.AuthenticationRequired);
  });

  it("passes through RateLimited (429)", async () => {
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
      handleToolCall(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.RateLimited);
  });

  it("passes through UpstreamError (5xx)", async () => {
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
      handleToolCall(client, SAMPLE_INPUT),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
  });
});

describe("TOOL_CALL_INPUT_SCHEMA", () => {
  it("accepts the minimal valid input (tools + messages)", () => {
    const parsed = TOOL_CALL_INPUT_SCHEMA.parse(SAMPLE_INPUT);
    expect(parsed.tools).toEqual([SAMPLE_TOOL]);
    expect(parsed.messages).toEqual(SAMPLE_INPUT.messages);
    expect(parsed.model).toBe(M3_MODEL);
  });

  it("rejects an empty `tools` array", () => {
    const result = TOOL_CALL_INPUT_SCHEMA.safeParse({
      tools: [],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(/tools/);
    }
  });

  it("rejects missing `tools`", () => {
    const result = TOOL_CALL_INPUT_SCHEMA.safeParse({
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.success).toBe(false);
  });

  it("rejects an empty `messages` array", () => {
    const result = TOOL_CALL_INPUT_SCHEMA.safeParse({
      tools: [SAMPLE_TOOL],
      messages: [],
    });
    expect(result.success).toBe(false);
  });

  it("defaults `model` to MiniMax-M3", () => {
    const parsed = TOOL_CALL_INPUT_SCHEMA.parse({
      tools: [SAMPLE_TOOL],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(parsed.model).toBe(M3_MODEL);
  });

  it("accepts the string forms of `tool_choice` (verbatim)", () => {
    for (const v of ["auto", "none", "required"]) {
      const parsed = TOOL_CALL_INPUT_SCHEMA.parse({
        tools: [SAMPLE_TOOL],
        messages: [{ role: "user", content: "hi" }],
        tool_choice: v,
      });
      expect(parsed.tool_choice).toBe(v);
    }
  });

  it("accepts the object form of `tool_choice` (verbatim)", () => {
    const choice = { type: "function", function: { name: "get_weather" } };
    const parsed = TOOL_CALL_INPUT_SCHEMA.parse({
      tools: [SAMPLE_TOOL],
      messages: [{ role: "user", content: "hi" }],
      tool_choice: choice,
    });
    expect(parsed.tool_choice).toEqual(choice);
  });

  it("accepts a totally-arbitrary `tool_choice` value (verbatim passthrough)", () => {
    // Future upstream extensions should pass through unchanged.
    const weird = { type: "custom", value: 42, anything: [1, 2, 3] };
    const parsed = TOOL_CALL_INPUT_SCHEMA.parse({
      tools: [SAMPLE_TOOL],
      messages: [{ role: "user", content: "hi" }],
      tool_choice: weird,
    });
    expect(parsed.tool_choice).toEqual(weird);
  });

  it("rejects max_tokens above 1,000,000", () => {
    const result = TOOL_CALL_INPUT_SCHEMA.safeParse({
      tools: [SAMPLE_TOOL],
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 1_000_001,
    });
    expect(result.success).toBe(false);
  });

  it("rejects out-of-range temperature", () => {
    const result = TOOL_CALL_INPUT_SCHEMA.safeParse({
      tools: [SAMPLE_TOOL],
      messages: [{ role: "user", content: "hi" }],
      temperature: 5,
    });
    expect(result.success).toBe(false);
  });
});

describe("handleToolCall — non-streaming contract", () => {
  it("does not set stream=true on the request sent to the client", async () => {
    const { client, calls } = makeClientStub([
      toolCallsResponse([SAMPLE_TOOL_CALL], "tool_calls"),
    ]);
    await handleToolCall(client, SAMPLE_INPUT);
    expect(calls[0]!.stream).not.toBe(true);
  });
});

// --- Helpers --------------------------------------------------------------

/**
 * Build a `ChatCompletionResponse` with a single assistant choice
 * that has the given `tool_calls` and `finish_reason`. Defaults to
 * the MiniMax-M3 model and an empty `content` (the typical shape
 * when the model is proposing a tool call without any lead-in
 * text).
 */
function toolCallsResponse(
  toolCalls: ToolCall[],
  finishReason: string,
): ChatCompletionResponse {
  return {
    id: "chatcmpl-abc",
    object: "chat.completion",
    created: 1_700_000_000,
    model: M3_MODEL,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "",
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
  };
}
