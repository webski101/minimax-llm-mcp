// Local token counter for MiniMax M3 prompts.
//
// This module is the engine behind the `minimax_count_tokens` MCP tool.
// It uses the BPE tokenizer from `gpt-tokenizer` with the `cl100k_base`
// encoding — the same encoding the OpenAI tiktoken library uses for
// GPT-3.5 / GPT-4 token counts. The result is a *local estimate*; the
// actual upstream token usage is reported in the chat response's
// `usage` block (see `src/client.ts`).
//
// Per the parent plan AC-7, the result reports:
//   - the total token count;
//   - the model name (defaults to MiniMax-M3);
//   - the encoding label (cl100k_base); and
//   - a per-message breakdown so the caller can see which message
//     contributes the most to the prompt.
//
// No HTTP calls. The function is pure; the same input always produces
// the same output. Tests pin a few known strings to verify determinism.

import { encode } from "gpt-tokenizer/encoding/cl100k_base";
import { z } from "zod";

/** The BPE encoding this module uses for all token counts. */
export const COUNT_TOKENS_ENCODING = "cl100k_base";

/** Default model name reported in the result. */
export const DEFAULT_COUNT_TOKENS_MODEL = "MiniMax-M3";

/** A single chat-style message accepted by `countTokens`. */
export interface CountTokensMessage {
  role: string;
  content: string;
  name?: string;
  tool_call_id?: string;
}

/** Per-message token breakdown entry. */
export interface CountTokensPerMessage {
  role: string;
  tokens: number;
}

/** The full result of a `countTokens` call. */
export interface CountTokensResult {
  total: number;
  model: string;
  encoding: string;
  per_message: CountTokensPerMessage[];
}

/** Optional inputs to `countTokens`. */
export interface CountTokensOptions {
  /** Override the model name reported in the result. */
  model?: string;
}

/** Zod schema for a single message in the `minimax_count_tokens` input. */
const countTokensMessageSchema = z.object({
  role: z.string().min(1, "role must not be empty"),
  content: z.string(),
  name: z.string().optional(),
  tool_call_id: z.string().optional(),
});

/**
 * Zod schema for the `minimax_count_tokens` tool's input. The
 * schema accepts a non-empty `messages` array and an optional
 * `model` override; the engine reports `MiniMax-M3` when the
 * field is omitted.
 */
export const COUNT_TOKENS_INPUT_SCHEMA = z.object({
  /** Optional model name override. */
  model: z.string().optional(),
  /** Conversation to count. At least one message required. */
  messages: z
    .array(countTokensMessageSchema)
    .min(1, "messages must contain at least one entry"),
});

/** Inferred TypeScript type of the count-tokens tool's input. */
export type CountTokensInput = z.infer<typeof COUNT_TOKENS_INPUT_SCHEMA>;

/**
 * Tokenize each message's `content` with the `cl100k_base` encoding and
 * return the total, the per-message breakdown, the model name, and the
 * encoding label. The function is pure and deterministic.
 *
 * The token count is the sum of the per-message token counts. The model
 * name is reported as-is from `options.model` (or the default), and the
 * encoding is always `cl100k_base`. No HTTP calls; no side effects.
 */
export function countTokens(
  messages: readonly CountTokensMessage[],
  options: CountTokensOptions = {},
): CountTokensResult {
  const per_message: CountTokensPerMessage[] = messages.map((m) => ({
    role: m.role,
    tokens: encode(m.content).length,
  }));
  const total = per_message.reduce((sum, pm) => sum + pm.tokens, 0);
  return {
    total,
    model: options.model ?? DEFAULT_COUNT_TOKENS_MODEL,
    encoding: COUNT_TOKENS_ENCODING,
    per_message,
  };
}
