// The `minimax_complete` MCP tool — single-turn, non-streaming.
//
// A minimal text-completion-style tool: the caller supplies a `prompt`
// (and optionally a `system` string), and the tool wraps that into a
// one-message conversation and delegates to the shared chat handler
// in `./chat.ts`. The chat handler in turn calls the shared
// `MiniMaxClient` from `src/client.ts` — so the client, the auth
// header, the error mapping, the retry logic, and the timeout are all
// reused, not reimplemented.
//
// Per the parent plan AC-5:
//   - Input schema: required non-empty `prompt`, optional `system`
//     string, optional sampling parameters (temperature, top_p,
//     max_tokens, stop, presence/frequency penalty, user).
//   - Behavior: builds a single user message (plus an optional
//     leading system message) and delegates to the chat tool.
//   - Non-streaming only.

import { z } from "zod";
import { M3_MODEL, type MiniMaxClient, type ChatMessage } from "../client.js";
import { handleChat, type ChatResult } from "./chat.js";

/** Public result type — same shape as `ChatResult`. */
export type CompleteResult = ChatResult;

/** Re-export the cap so callers can compare against it without imports from chat. */
export { MAX_ALLOWED_MAX_TOKENS } from "./chat.js";

/** Zod schema for the `minimax_complete` tool's input. */
export const COMPLETE_INPUT_SCHEMA = z.object({
  /** Model string. Defaults to MiniMax-M3. */
  model: z.string().min(1, "model must not be empty").default(M3_MODEL),
  /** Required non-empty prompt. The single user turn. */
  prompt: z.string().min(1, "prompt must not be empty"),
  /** Optional system message prepended before the user prompt. */
  system: z.string().optional(),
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

/** Inferred TypeScript type of the complete tool's input. */
export type CompleteInput = z.infer<typeof COMPLETE_INPUT_SCHEMA>;

/**
 * Run a single-turn completion. Validates the input, constructs a
 * one-message conversation (with an optional leading system message),
 * and delegates to `handleChat` (which calls the shared
 * `MiniMaxClient`). The function is non-streaming.
 *
 * Throws:
 *   - `ZodError` if the input fails schema validation (empty prompt,
 *     out-of-range sampling parameters, max_tokens above the cap,
 *     etc.);
 *   - `InvalidRequest` (from the chat handler) when the upstream
 *     returns no `choices`;
 *   - the underlying `McpError` from the client on HTTP / network
 *     failure (401, 403, 429, 5xx, fetch rejection, etc.).
 */
export async function handleComplete(
  client: MiniMaxClient,
  input: CompleteInput,
  signal?: AbortSignal,
): Promise<CompleteResult> {
  // Validate the input via the schema (this also applies the
  // `model` default to MiniMax-M3).
  const validated = COMPLETE_INPUT_SCHEMA.parse(input);

  // Build the messages array: optional system message, then the
  // single user message containing the prompt. Per the parent plan
  // AC-5: "constructs a single user message (plus optional system)".
  const messages: ChatMessage[] = [];
  if (validated.system !== undefined) {
    messages.push({ role: "system", content: validated.system });
  }
  messages.push({ role: "user", content: validated.prompt });

  // Delegate to the chat handler. We forward the model, messages,
  // and any optional sampling parameters. Optional fields are
  // forwarded only when present so the request body stays minimal
  // (matching the chat tool's own conditional-spread pattern).
  return handleChat(
    client,
    {
      model: validated.model,
      messages,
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
    },
    signal,
  );
}
