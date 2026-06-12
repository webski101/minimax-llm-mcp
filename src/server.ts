// MCP server for minimax-llm-mcp.
//
// This module owns the `McpServer` instance and the tool
// registrations. It is the single source of truth for which tools
// the server exposes and how each one maps a tool call to the
// underlying engine in `src/tools/*.ts`.
//
// Per the parent plan AC-2, the server registers exactly four
// tools: `minimax_chat`, `minimax_complete`, `minimax_tool_call`,
// and `minimax_count_tokens`. Each tool:
//   1. Has a Zod-based input schema (defined in its respective
//      `src/tools/*.ts` module);
//   2. Validates the input via the schema; the SDK does this
//      automatically before the handler runs;
//   3. Calls the shared `MiniMaxClient` (created internally here
//      from the supplied `Config`);
//   4. Returns a single text content block.
//
// The server boot (stdio and SSE transports) is in
// `src/transports/`. This file is transport-agnostic.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "./config.js";
import { MiniMaxClient } from "./client.js";
import {
  CHAT_INPUT_SCHEMA,
  handleChat,
  type ChatInput,
} from "./tools/chat.js";
import {
  COMPLETE_INPUT_SCHEMA,
  handleComplete,
  type CompleteInput,
} from "./tools/complete.js";
import {
  TOOL_CALL_INPUT_SCHEMA,
  handleToolCall,
  type ToolCallInput,
} from "./tools/tool-call.js";
import {
  COUNT_TOKENS_INPUT_SCHEMA,
  countTokens,
  type CountTokensInput,
  type CountTokensResult,
} from "./tools/count-tokens.js";
import {
  EMBED_INPUT_SCHEMA,
  EMBED_TOOL_NAME,
  handleEmbed,
  type EmbedInput,
  type EmbedResult,
} from "./tools/embed.js";

/** Server name (used in the MCP `initialize` response). */
export const SERVER_NAME = "minimax-llm-mcp";

/**
 * Server version. Bumped by hand at release time; in a future slice
 * this can be read from `package.json` at build time.
 */
export const SERVER_VERSION = "0.1.0";

/**
 * Construct a fresh `McpServer` with all four tools registered.
 * The caller owns the returned server; it is not connected to any
 * transport. Use `startStdioServer` (or the SSE transport) to
 * actually serve MCP requests.
 *
 * The server is a one-shot object: the underlying `McpServer`
 * tracks registered tools, and the underlying `MiniMaxClient`
 * holds the API key from the supplied `Config`. Tests that want
 * a hermetic instance should pass a `Config` built from a frozen
 * `process.env` (via `loadConfig`).
 */
export function createServer(config: Config): McpServer {
  const client = new MiniMaxClient({ config });

  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // --- minimax_chat -----------------------------------------------------
  //
  // Non-streaming chat completion. Returns the assistant content
  // as a single text content block.
  server.registerTool(
    "minimax_chat",
    {
      description:
        "Non-streaming chat completion against MiniMax M3. " +
        "Returns the assistant content plus optional usage.",
      inputSchema: CHAT_INPUT_SCHEMA.shape,
    },
    async (args) => {
      const result = await handleChat(client, args as ChatInput);
      return {
        content: [{ type: "text" as const, text: result.content }],
      };
    },
  );

  // --- minimax_complete -------------------------------------------------
  //
  // Single-turn completion: prompt (plus optional system) wrapped
  // into a one-message conversation and delegated to the chat
  // handler.
  server.registerTool(
    "minimax_complete",
    {
      description:
        "Single-turn text completion against MiniMax M3. " +
        "Wraps a prompt (plus optional system) into a one-message " +
        "conversation and returns the assistant content.",
      inputSchema: COMPLETE_INPUT_SCHEMA.shape,
    },
    async (args) => {
      const result = await handleComplete(client, args as CompleteInput);
      return {
        content: [{ type: "text" as const, text: result.content }],
      };
    },
  );

  // --- minimax_tool_call ------------------------------------------------
  //
  // M3-native tool-use passthrough. When the upstream finishes
  // with `finish_reason: "tool_calls"`, the result is surfaced as
  // a structured JSON block in the MCP text content (per the
  // parent plan AC-6).
  server.registerTool(
    "minimax_tool_call",
    {
      description:
        "M3-native tool-use passthrough. Forwards `tools` and " +
        "`tool_choice` verbatim to MiniMax M3 and returns the " +
        "assistant content plus any proposed tool_calls. When the " +
        "upstream finishes with finish_reason 'tool_calls', the " +
        "text content is a structured JSON block with the call " +
        "list.",
      inputSchema: TOOL_CALL_INPUT_SCHEMA.shape,
    },
    async (args) => {
      const result = await handleToolCall(client, args as ToolCallInput);
      // The structured payload (when set) is the JSON-serialized
      // text content; otherwise the plain assistant content. This
      // matches the parent plan's contract: "the response is
      // returned as a structured JSON block inside the MCP text
      // content" when finish_reason is "tool_calls".
      const text = result.tool_call_payload
        ? JSON.stringify(result.tool_call_payload)
        : result.content;
      return {
        content: [{ type: "text" as const, text }],
      };
    },
  );

  // --- minimax_count_tokens ---------------------------------------------
  //
  // Local token count using cl100k_base encoding. Pure function
  // (no HTTP). The result is JSON-serialized into the text
  // content for easy client parsing.
  server.registerTool(
    "minimax_count_tokens",
    {
      description:
        "Local token count for a conversation using the cl100k_base " +
        "BPE encoding. Returns total, model, encoding, and a per-message " +
        "breakdown. Does not make a network call.",
      inputSchema: COUNT_TOKENS_INPUT_SCHEMA.shape,
    },
    async (args) => {
      const input = args as CountTokensInput;
      const result: CountTokensResult = countTokens(input.messages, {
        ...(input.model !== undefined ? { model: input.model } : {}),
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    },
  );

  // --- minimax_embed (optional, gated) -----------------------------------
  //
  // Per the parent plan AC-13 (stretch goal), this tool is
  // registered only when `MINIMAX_EMBEDDING_ENABLED === true`.
  // The engine (`handleEmbed`) also runtime-checks the flag
  // and throws `InvalidRequest` if the caller is somehow
  // misconfigured — defense in depth.
  if (config.MINIMAX_EMBEDDING_ENABLED) {
    server.registerTool(
      EMBED_TOOL_NAME,
      {
        description:
          "Compute embeddings for a single text or a batch of " +
          "texts. Returns one embedding vector per input text, " +
          "plus the model name and token usage. Optional: only " +
          "registered when MINIMAX_EMBEDDING_ENABLED=true.",
        inputSchema: EMBED_INPUT_SCHEMA.shape,
      },
      async (args) => {
        const input = args as EmbedInput;
        const result: EmbedResult = await handleEmbed(client, input, {
          enabled: true,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
        };
      },
    );
  }

  return server;
}
