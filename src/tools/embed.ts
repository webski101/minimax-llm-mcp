// The `minimax_embed` MCP tool — optional, gated by the
// `MINIMAX_EMBEDDING_ENABLED` config flag.
//
// Per the parent plan AC-13 (stretch goal):
//   - Input schema accepts a string OR a string[] of texts, and
//     an optional model name override.
//   - Output includes an `embeddings` array (one vector per
//     input text), the `model` used, and `usage` token counts.
//   - The tool is *registered* only when
//     `MINIMAX_EMBEDDING_ENABLED === true`. The server-boot
//     layer (`src/server.ts`) enforces the gate; this module
//     is the engine.
//   - If the engine is somehow called with the gate off (e.g.,
//     a test that bypasses the server), it throws a clear
//     `InvalidRequest` McpError so the failure mode is loud.

import { z } from "zod";
import { M3_MODEL, type MiniMaxClient } from "../client.js";
import { invalidRequest } from "../errors.js";
import {
  handleChat,
  type ChatResult,
  type ChatInput,
} from "./chat.js";

/**
 * Re-export of the tool name so the server-boot layer can
 * register it conditionally. Centralized here to keep the
 * wire name and the engine in sync.
 */
export const EMBED_TOOL_NAME = "minimax_embed";

/** Zod schema for a single text or array of texts. */
const inputSchema = z.union([
  z.string().min(1, "input must be a non-empty string"),
  z
    .array(z.string().min(1, "input[] entries must be non-empty"))
    .min(1, "input[] must have at least one entry"),
]);

/** Zod schema for the `minimax_embed` tool's input. */
export const EMBED_INPUT_SCHEMA = z.object({
  /** Single text or array of texts to embed. */
  input: inputSchema,
  /** Optional model name override. Defaults to MiniMax-M3. */
  model: z.string().optional(),
  /**
   * Optional end-user identifier for upstream abuse tracking.
   * Forwarded verbatim.
   */
  user: z.string().optional(),
});

/** Inferred TypeScript type of the embed tool's input. */
export type EmbedInput = z.infer<typeof EMBED_INPUT_SCHEMA>;

/** A single embedding vector in the response. */
export interface Embedding {
  /** The index of this embedding in the input batch. */
  index: number;
  /** Always `"embedding"` for embedding responses. */
  object: string;
  /** The embedding vector (an array of floats). */
  embedding: number[];
}

/** Token usage for an embeddings call. */
export interface EmbedUsage {
  prompt_tokens: number;
  total_tokens: number;
}

/** Result of an embeddings call (used as the JSON-serialized text content). */
export interface EmbedResult {
  embeddings: Embedding[];
  model: string;
  usage: EmbedUsage;
}

/** Canonical, thrown by `handleEmbed` when the feature flag is off. */
export class EmbeddingDisabledError extends Error {
  override readonly name = "EmbeddingDisabledError";
  constructor() {
    super(
      "minimax_embed is disabled. Set MINIMAX_EMBEDDING_ENABLED=true to enable it.",
    );
  }
}

/**
 * Run an embeddings call. The function:
 *   1. Refuses to run if `enabled` is false — throws an
 *      `InvalidRequest` `McpError` so the failure is loud at
 *      the MCP transport layer.
 *   2. POSTs to the MiniMax embeddings endpoint
 *      (`/embeddings` under the configured base URL) and
 *      returns the parsed response.
 *
 * The caller (server-boot in `src/server.ts`) is responsible
 * for *not registering* the tool when the gate is off. The
 * runtime check here is a defense-in-depth backstop in case
 * the engine is invoked directly (e.g., from a test).
 */
export async function handleEmbed(
  client: MiniMaxClient,
  input: EmbedInput,
  options: { enabled: boolean; signal?: AbortSignal } = { enabled: true },
): Promise<EmbedResult> {
  if (!options.enabled) {
    // Surface as InvalidRequest so the MCP transport renders a
    // clean error to the client. The schema-mismatch is on the
    // caller's side (they registered the tool when they
    // shouldn't have), not the caller's input.
    invalidRequest(
      "minimax_embed is disabled. Set MINIMAX_EMBEDDING_ENABLED=true to enable it.",
    );
  }

  const response = await client.embeddings(
    {
      // The MiniMax embeddings endpoint accepts the same
      // `model` field as chat; we default to the M3 string
      // (matching the chat tool's default).
      ...(input.model !== undefined ? { model: input.model } : { model: M3_MODEL }),
      input: input.input,
      ...(input.user !== undefined ? { user: input.user } : {}),
    },
    options.signal,
  );

  if (!response.data || response.data.length === 0) {
    invalidRequest("Upstream returned an embeddings response with no data");
  }

  return {
    embeddings: response.data,
    model: response.model,
    usage: response.usage,
  };
}

// Re-exports kept for tests that want to type-check the chat
// path. Not used at runtime by the embed tool itself.
export type { ChatInput, ChatResult };
