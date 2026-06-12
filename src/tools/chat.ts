// The `minimax_chat` MCP tool — both non-streaming and streaming modes.
//
// The tool is a thin wrapper around `MiniMaxClient` from `src/client.ts`.
// It owns four things the client doesn't:
//   1. A Zod input schema (`CHAT_INPUT_SCHEMA`) that pins the tool's
//      public surface and rejects obviously-invalid inputs (empty
//      `messages`, `max_tokens` over the 1,000,000 cap, out-of-range
//      sampling parameters, etc.) at the schema layer.
//   2. A pure `handleChat` (non-streaming) handler that calls
//      `client.chatCompletion` and shapes the raw response into
//      `{ content, finish_reason, model, usage }`.
//   3. A pure `handleChatStream` (streaming) handler that calls
//      `client.streamChatCompletion`, reads the SSE body via
//      `TextDecoder` + `ReadableStream` reader, and accumulates
//      `delta.content` chunks into a single string. Stops at the
//      `data: [DONE]` terminator.
//   4. Defensive guards (e.g. an empty `choices` array) that surface
//      as `InvalidRequest` so the upstream-shape regression is loud.
//
// The actual MCP `server.tool(name, schema, handler)` registration
// lives in a later slice (server boot). This module is the engine.

import { z } from "zod";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { invalidRequest } from "../errors.js";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionUsage,
  MiniMaxClient,
} from "../client.js";
import { M3_MODEL, type ToolCall } from "../client.js";

/**
 * Hard cap on `max_tokens` per the parent plan's security section:
 * "rejection of max_tokens above 1,000,000 as InvalidRequest".
 * Exceeding this throws an `InvalidRequest` McpError.
 */
export const MAX_ALLOWED_MAX_TOKENS = 1_000_000;

/** Zod schema for a single chat message. Mirrors the OpenAI shape. */
const chatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool", "function"]),
  content: z.string(),
  name: z.string().optional(),
  tool_call_id: z.string().optional(),
});

/** Zod schema for the `minimax_chat` tool's input. */
export const CHAT_INPUT_SCHEMA = z.object({
  model: z.string().min(1, "model must not be empty").default(M3_MODEL),
  messages: z
    .array(chatMessageSchema)
    .min(1, "messages must contain at least one entry"),
  /**
   * OpenAI-compatible `tools` array. The shape is open-ended
   * (`z.unknown()` per entry) so the server forwards the array
   * verbatim without re-validating the function definitions; the
   * upstream API is the source of truth for the canonical shape.
   */
  tools: z.array(z.unknown()).optional(),
  /**
   * OpenAI-compatible `tool_choice` value. Accepts the standard
   * string forms (`"auto"`, `"none"`, `"required"`) or the
   * `{"type": "function", "function": {"name": "..."}}` object form.
   * For "verbatim" passthrough we use `z.unknown()`.
   */
  tool_choice: z.unknown().optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  n: z.number().int().positive().optional(),
  max_tokens: z
    .number()
    .int()
    .positive("max_tokens must be > 0")
    .max(MAX_ALLOWED_MAX_TOKENS, `max_tokens must be <= ${MAX_ALLOWED_MAX_TOKENS}`)
    .optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
  user: z.string().optional(),
});

/** Inferred TypeScript type of the chat tool's input. */
export type ChatInput = z.infer<typeof CHAT_INPUT_SCHEMA>;

/** Public result type returned by `handleChat`. */
export interface ChatResult {
  content: string;
  finish_reason: string | null;
  model: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  /**
   * Tool calls proposed by the model on the first choice's
   * assistant message, if any. Mirrors the upstream shape; see
   * `ToolCall` in `src/client.ts`.
   */
  tool_calls?: ToolCall[];
}

/**
 * Run a non-streaming chat completion. The input is expected to have
 * already passed `CHAT_INPUT_SCHEMA.safeParse`. Throws:
 *   - `InvalidRequest` (via `invalidRequest`) when the upstream returns
 *     no `choices` (an unexpected shape, but we treat it as a 4xx);
 *   - the underlying `McpError` from the client on HTTP / network
 *     failure (401, 403, 429, 5xx, fetch rejection, etc.).
 */
export async function handleChat(
  client: MiniMaxClient,
  input: ChatInput,
  signal?: AbortSignal,
): Promise<ChatResult> {
  // Build the client request. The schema has already validated
  // `max_tokens` and the optional sampling-parameter ranges; we just
  // forward the call.
  const request: ChatCompletionRequest = {
    model: input.model,
    messages: input.messages,
    // `tools` and `tool_choice` are forwarded verbatim per the
    // parent plan AC-6: "forwards tools and tool_choice verbatim".
    // The Zod schema accepts any shape so upstream extensions
    // (e.g. new `tool_choice` variants) don't require a server
    // release.
    ...(input.tools !== undefined ? { tools: input.tools } : {}),
    ...(input.tool_choice !== undefined
      ? { tool_choice: input.tool_choice }
      : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.top_p !== undefined ? { top_p: input.top_p } : {}),
    ...(input.n !== undefined ? { n: input.n } : {}),
    ...(input.max_tokens !== undefined ? { max_tokens: input.max_tokens } : {}),
    ...(input.stop !== undefined ? { stop: input.stop } : {}),
    ...(input.presence_penalty !== undefined
      ? { presence_penalty: input.presence_penalty }
      : {}),
    ...(input.frequency_penalty !== undefined
      ? { frequency_penalty: input.frequency_penalty }
      : {}),
    ...(input.user !== undefined ? { user: input.user } : {}),
  };

  const response: ChatCompletionResponse = await client.chatCompletion(
    request,
    signal,
  );

  const choice = response.choices[0];
  if (!choice) {
    invalidRequest("Upstream returned a chat completion with no choices");
  }

  // Extract tool_calls from the first choice's message. The upstream
  // places `tool_calls` on the message (not the choice), and only
  // when the model is proposing function calls. We surface the field
  // on the result so `handleToolCall` (and any future callers) can
  // consume it without a second pass through the response.
  const result: ChatResult = {
    content: choice.message.content,
    finish_reason: choice.finish_reason,
    model: response.model,
    usage: response.usage,
  };
  if (choice.message.tool_calls && choice.message.tool_calls.length > 0) {
    result.tool_calls = choice.message.tool_calls;
  }
  return result;
}

// Re-export `McpError` and `ErrorCode` from the SDK so server-boot code
// that imports this module can re-throw the same error types without a
// second import.
export { ErrorCode, McpError };

// ---------------------------------------------------------------------------
// Streaming support
// ---------------------------------------------------------------------------

/** Options accepted by `handleChatStream`. */
export interface ChatStreamOptions {
  /** Optional external abort signal composed with the client's timeout. */
  signal?: AbortSignal;
  /**
   * Optional callback invoked for each non-empty `delta.content` chunk
   * as it arrives. Useful for incremental UI rendering (token-by-token).
   * If omitted, the caller only sees the final concatenated string.
   */
  onDelta?: (delta: string) => void;
}

/** Result returned by `handleChatStream`. */
export interface ChatStreamResult {
  /** Concatenated `delta.content` across all SSE events. */
  content: string;
  /** The finish reason from the final SSE event (or `null` if absent). */
  finish_reason: string | null;
  /** The model name from the SSE response (or `""` if absent). */
  model: string;
  /** Token usage, if the upstream included a `usage` field in any event. */
  usage?: ChatCompletionUsage;
}

/**
 * Run a streaming chat completion. POSTs to the chat completions
 * endpoint with `stream: true`, parses the SSE response line-by-line,
 * and concatenates `delta.content` chunks into a single string. The
 * optional `onDelta` callback is invoked for each non-empty delta
 * (useful for incremental UI rendering).
 *
 * The parser is the same shape the OpenAI streaming API uses:
 *   - Events are separated by `\n\n`;
 *   - Each event has one or more `data: <payload>` lines;
 *   - The literal `data: [DONE]` terminator ends the stream.
 *
 * Malformed JSON lines are skipped (not fatal). The parser is
 * chunk-boundary safe: an event that straddles two `ReadableStream`
 * reads is reassembled in an internal buffer.
 *
 * Throws:
 *   - `InvalidRequest` (via `invalidRequest`) when the upstream
 *     returns no `choices` in any event;
 *   - the underlying `McpError` from the client on HTTP / network
 *     failure (401, 403, 429, 5xx, fetch rejection, etc.).
 */
export async function handleChatStream(
  client: MiniMaxClient,
  input: ChatInput,
  options: ChatStreamOptions = {},
): Promise<ChatStreamResult> {
  // Validate via the same schema the non-streaming path uses.
  const validated = CHAT_INPUT_SCHEMA.parse(input);

  const request: ChatCompletionRequest = {
    model: validated.model,
    messages: validated.messages,
    stream: true,
    ...(validated.tools !== undefined ? { tools: validated.tools } : {}),
    ...(validated.tool_choice !== undefined
      ? { tool_choice: validated.tool_choice }
      : {}),
    ...(validated.temperature !== undefined ? { temperature: validated.temperature } : {}),
    ...(validated.top_p !== undefined ? { top_p: validated.top_p } : {}),
    ...(validated.n !== undefined ? { n: validated.n } : {}),
    ...(validated.max_tokens !== undefined ? { max_tokens: validated.max_tokens } : {}),
    ...(validated.stop !== undefined ? { stop: validated.stop } : {}),
    ...(validated.presence_penalty !== undefined
      ? { presence_penalty: validated.presence_penalty }
      : {}),
    ...(validated.frequency_penalty !== undefined
      ? { frequency_penalty: validated.frequency_penalty }
      : {}),
    ...(validated.user !== undefined ? { user: validated.user } : {}),
  };

  const response = await client.streamChatCompletion(request, options.signal);
  if (!response.body) {
    invalidRequest("Upstream returned a streaming response with no body");
  }

  return parseSseStream(response.body, options);
}

// ---------------------------------------------------------------------------
// SSE parser
// ---------------------------------------------------------------------------

/** Shape of a single parsed `data:` JSON payload from the upstream. */
interface SseChatDeltaPayload {
  id?: string;
  object?: string;
  model?: string;
  choices?: Array<{
    index?: number;
    delta?: {
      role?: string;
      content?: string | null;
    };
    finish_reason?: string | null;
  }>;
  usage?: ChatCompletionUsage;
}

/**
 * Drain an SSE byte stream, accumulating `delta.content` from every
 * `data:` line until the `[DONE]` sentinel is seen. The function is
 * tolerant of malformed payloads (they are skipped) and of partial
 * reads (events are buffered across chunk boundaries).
 */
async function parseSseStream(
  body: ReadableStream<Uint8Array>,
  options: ChatStreamOptions,
): Promise<ChatStreamResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let content = "";
  let finishReason: string | null = null;
  let model = "";
  let usage: ChatCompletionUsage | undefined;
  let sawAnyChoice = false;

  const applyDataLine = (data: string): void => {
    if (data.length === 0) return;
    let parsed: SseChatDeltaPayload;
    try {
      parsed = JSON.parse(data) as SseChatDeltaPayload;
    } catch {
      // Skip malformed payloads — the rest of the stream may still
      // be valid, and there's no way to surface a partial-stream
      // parse error to the caller in a useful way.
      return;
    }
    const choice = parsed.choices?.[0];
    if (choice) {
      sawAnyChoice = true;
      const delta = choice.delta?.content;
      if (typeof delta === "string" && delta.length > 0) {
        content += delta;
        options.onDelta?.(delta);
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
        finishReason = choice.finish_reason;
      }
    }
    if (typeof parsed.model === "string" && parsed.model.length > 0) {
      model = parsed.model;
    }
    if (parsed.usage) {
      usage = parsed.usage;
    }
  };

  const finalize = (): ChatStreamResult => {
    if (!sawAnyChoice) {
      invalidRequest("Upstream returned an SSE stream with no choices");
    }
    return {
      content,
      finish_reason: finishReason,
      model,
      usage,
    };
  };

  try {
    // Read until the upstream closes the stream.
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      // `stream: true` so a multi-byte UTF-8 sequence that straddles
      // two chunks is reassembled.
      buffer += decoder.decode(value, { stream: true });

      // SSE event boundary is a blank line (double newline).
      const events = buffer.split("\n\n");
      // The last element may be a partial event; keep it in the buffer.
      buffer = events.pop() ?? "";

      for (const event of events) {
        // An event is one or more `data: <line>` lines. We split on
        // single newlines and keep only the data lines.
        const dataLines = event
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length).trim());

        if (dataLines.length === 0) {
          continue;
        }

        // Per the OpenAI streaming contract, an event that includes
        // the literal sentinel `data: [DONE]` ends the stream. We
        // also tolerate the sentinel being mixed with other data
        // lines by treating any matching line as the terminator.
        const sentinelIdx = dataLines.indexOf("[DONE]");
        if (sentinelIdx !== -1) {
          // Process any data lines that appeared *before* the sentinel
          // in this same event before returning.
          for (let i = 0; i < sentinelIdx; i++) {
            applyDataLine(dataLines[i]!);
          }
          return finalize();
        }

        for (const data of dataLines) {
          applyDataLine(data);
        }
      }
    }

    // Stream ended without a `[DONE]` sentinel (some upstreams do
    // this). Return whatever we accumulated.
    return finalize();
  } finally {
    reader.releaseLock();
  }
}

