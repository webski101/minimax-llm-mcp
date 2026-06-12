// The `minimax_tool_call` MCP tool — M3-native tool-use passthrough.
//
// Per the parent plan AC-6:
//   - The tool forwards `tools` and `tool_choice` verbatim to the
//     upstream API (no shape validation, no transformation).
//   - The tool returns `content`, optional `tool_calls`, and
//     `finish_reason` from the upstream's first choice.
//   - When `finish_reason === "tool_calls"`, the response is
//     returned as a structured JSON block inside the MCP text
//     content (so a downstream MCP client that only sees the text
//     payload still gets a parseable object with the call list).
//
// The actual upstream call goes through the chat handler in
// `./chat.ts` (which itself uses the shared `MiniMaxClient` from
// `src/client.ts`). The chat handler already extracts `tool_calls`
// from the response; this module adds the tool-use-specific schema
// and the "structured payload on tool_calls finish_reason" wrapper.

import { z } from "zod";
import { M3_MODEL, type ToolCall, type MiniMaxClient } from "../client.js";
import { handleChat, type ChatResult, type ChatInput } from "./chat.js";

/**
 * Structured payload returned when the upstream finishes with
 * `finish_reason: "tool_calls"`. The MCP server-boot layer JSON-
 * serializes this object as the tool's `text` content (per AC-6:
 * "the response is returned as a structured JSON block inside the
 * MCP text content").
 */
export interface ToolCallPayload {
  content: string;
  finish_reason: "tool_calls" | string;
  model: string;
  tool_calls: ToolCall[];
}

/** Public result type returned by `handleToolCall`. */
export interface ToolCallResult {
  /** The text content of the assistant message (may be empty when finish_reason is "tool_calls"). */
  content: string;
  /** The finish reason from the upstream's first choice. */
  finish_reason: string | null;
  /** The model name reported by the upstream. */
  model: string;
  /** Token usage, if the upstream included a `usage` field. */
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  /**
   * Tool calls proposed by the model. Mirrors the OpenAI
   * tool-use shape; the `arguments` field is a JSON-encoded
   * string (the model is responsible for producing valid JSON).
   */
  tool_calls?: ToolCall[];
  /**
   * The structured payload, set when `finish_reason` is
   * `"tool_calls"`. The MCP server-boot layer JSON-serializes
   * this object as the tool's text content so a downstream
   * client that only sees the text payload can still parse the
   * call list.
   */
  tool_call_payload?: ToolCallPayload;
}

/** Zod schema for the `minimax_tool_call` tool's input. */
export const TOOL_CALL_INPUT_SCHEMA = z.object({
  /** Model string. Defaults to MiniMax-M3. */
  model: z.string().min(1, "model must not be empty").default(M3_MODEL),
  /** Conversation so far. At least one message required. */
  messages: z
    .array(
      z.object({
        role: z.enum(["system", "user", "assistant", "tool", "function"]),
        content: z.string(),
        name: z.string().optional(),
        tool_call_id: z.string().optional(),
      }),
    )
    .min(1, "messages must contain at least one entry"),
  /**
   * OpenAI-compatible `tools` array. Required for this tool —
   * a tool call without a tool definition is undefined. The
   * element shape is `z.unknown()` to permit "verbatim"
   * passthrough per the parent plan.
   */
  tools: z
    .array(z.unknown())
    .min(1, "tools must contain at least one tool definition"),
  /**
   * OpenAI-compatible `tool_choice`. Optional. `z.unknown()` to
   * permit the three string forms (`"auto"`, `"none"`,
   * `"required"`) and the object form
   * `{"type": "function", "function": {"name": "..."}}`.
   */
  tool_choice: z.unknown().optional(),
  /** Sampling temperature in [0, 2]. */
  temperature: z.number().min(0).max(2).optional(),
  /** Nucleus sampling cutoff in [0, 1]. */
  top_p: z.number().min(0).max(1).optional(),
  /** Max output tokens. Hard-capped at 1,000,000. */
  max_tokens: z
    .number()
    .int()
    .positive("max_tokens must be > 0")
    .max(1_000_000, "max_tokens must be <= 1000000")
    .optional(),
  /** Stop sequence(s). Either a single string or an array of strings. */
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  /** Presence penalty in [-2, 2]. */
  presence_penalty: z.number().min(-2).max(2).optional(),
  /** Frequency penalty in [-2, 2]. */
  frequency_penalty: z.number().min(-2).max(2).optional(),
  /** Optional end-user identifier for upstream abuse tracking. */
  user: z.string().optional(),
});

/** Inferred TypeScript type of the tool-call tool's input. */
export type ToolCallInput = z.infer<typeof TOOL_CALL_INPUT_SCHEMA>;

/**
 * Run a tool-use completion. The function:
 *   1. Validates the input via `TOOL_CALL_INPUT_SCHEMA`.
 *   2. Forwards the call to the shared chat handler
 *      (`handleChat`), which itself calls the shared
 *      `MiniMaxClient`. The chat handler already extracts
 *      `tool_calls` from the response.
 *   3. When `finish_reason === "tool_calls"` and `tool_calls` is
 *      present, builds a `ToolCallPayload` (the structured JSON
 *      block that the MCP text content should be set to).
 *
 * The function is non-streaming. Throws:
 *   - `ZodError` if the input fails schema validation (empty
 *     `tools`, missing `tools`, etc.);
 *   - `InvalidRequest` (from the chat handler) when the upstream
 *     returns no `choices`;
 *   - the underlying `McpError` from the client on HTTP / network
 *     failure.
 */
export async function handleToolCall(
  client: MiniMaxClient,
  input: ToolCallInput,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  // Validate the input (this also applies the `model` default).
  const validated = TOOL_CALL_INPUT_SCHEMA.parse(input);

  // Build the chat-shaped input. The chat handler accepts the
  // same `tools` / `tool_choice` fields via the (now-extended)
  // CHAT_INPUT_SCHEMA; the schema's `z.unknown()` lets us
  // forward the verbatim shape with no re-validation.
  const chatInput: ChatInput = {
    model: validated.model,
    messages: validated.messages,
    tools: validated.tools,
    ...(validated.tool_choice !== undefined
      ? { tool_choice: validated.tool_choice }
      : {}),
    ...(validated.temperature !== undefined
      ? { temperature: validated.temperature }
      : {}),
    ...(validated.top_p !== undefined ? { top_p: validated.top_p } : {}),
    ...(validated.max_tokens !== undefined
      ? { max_tokens: validated.max_tokens }
      : {}),
    ...(validated.stop !== undefined ? { stop: validated.stop } : {}),
    ...(validated.presence_penalty !== undefined
      ? { presence_penalty: validated.presence_penalty }
      : {}),
    ...(validated.frequency_penalty !== undefined
      ? { frequency_penalty: validated.frequency_penalty }
      : {}),
    ...(validated.user !== undefined ? { user: validated.user } : {}),
  };

  const chatResult: ChatResult = await handleChat(client, chatInput, signal);

  // Compose the result. The structured payload is set only when
  // the upstream actually proposed tool calls; otherwise the
  // caller gets just the content (mirroring the plain chat
  // handler's behavior).
  const result: ToolCallResult = {
    content: chatResult.content,
    finish_reason: chatResult.finish_reason,
    model: chatResult.model,
    usage: chatResult.usage,
  };
  if (chatResult.tool_calls && chatResult.tool_calls.length > 0) {
    result.tool_calls = chatResult.tool_calls;
    if (chatResult.finish_reason === "tool_calls") {
      result.tool_call_payload = {
        content: chatResult.content,
        finish_reason: chatResult.finish_reason,
        model: chatResult.model,
        tool_calls: chatResult.tool_calls,
      };
    }
  }
  return result;
}
