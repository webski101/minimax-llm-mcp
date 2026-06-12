// HTTP client for the MiniMax M3 LLM API.
//
// The MiniMax M3 endpoint is OpenAI-compatible:
//   POST https://api.minimax.io/v1/text/chatcompletion_v2
//   Authorization: Bearer ${MINIMAX_API_KEY}
//   model: MiniMax-M3
//
// `MiniMaxClient` wraps the small set of cross-cutting concerns every
// upstream call needs:
//   - `Authorization: Bearer ${MINIMAX_API_KEY}` on every request;
//   - JSON-serialized bodies and `Content-Type: application/json` headers;
//   - Per-request timeout via `AbortController`, set from
//     `config.REQUEST_TIMEOUT_MS` (default 5 minutes);
//   - HTTP status -> McpError mapping per the parent plan AC-4 / AC-8:
//       401, 403 -> AuthenticationRequired
//       429      -> RateLimited  (with optional one-shot retry)
//       5xx      -> UpstreamError
//       other 4xx -> InvalidRequest
//   - Network failures (fetch rejection, abort, DNS) -> UpstreamError;
//   - Error messages redacted so the API key never appears in them;
//   - One-shot retry on 429 with exponential backoff, gated on
//     `config.RETRY_ON_429`.
//
// The base URL and chat path are passed in `ClientOptions` so tests can
// point at `http://localhost` and intercept with a mocked `fetch`.

import type { Config } from "./config.js";
import {
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import {
  authenticationRequired,
  invalidRequest,
  rateLimited,
  upstreamError,
  type ErrorData,
} from "./errors.js";

/** Default base URL for the MiniMax M3 LLM API. OpenAI-compatible. */
export const DEFAULT_BASE_URL = "https://api.minimax.io/v1";

/**
 * Path for the MiniMax M3 chat-completions endpoint. The M3 endpoint
 * is named `text/chatcompletion_v2` (not the OpenAI `/chat/completions`)
 * but accepts the same request/response body shape.
 */
export const CHAT_COMPLETIONS_PATH = "/text/chatcompletion_v2";

/** The MiniMax M3 model string. */
export const M3_MODEL = "MiniMax-M3";

/** Path for the MiniMax embeddings endpoint. OpenAI-compatible. */
export const EMBEDDINGS_PATH = "/embeddings";

/** Default wait (ms) before the one-shot retry on 429. */
export const DEFAULT_RETRY_BACKOFF_MS = 1000;

/** Maximum length of an upstream error body embedded in a thrown error. */
export const MAX_ERROR_BODY_CHARS = 200;

/** A chat message in OpenAI-compatible form. */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool" | "function";
  content: string;
  name?: string;
  tool_call_id?: string;
  /**
   * Tool calls proposed by the model on an assistant message. The
   * shape mirrors OpenAI's tool-use response: each call has an `id`,
   * a `type` (always `"function"` for now), and a `function` block
   * whose `arguments` is a JSON-encoded string. `arguments` is left
   * as a string (not a parsed object) so we don't lose upstream
   * fidelity and so callers can decide when to parse it.
   */
  tool_calls?: ToolCall[];
}

/**
 * A single tool call returned by the upstream in a chat completion
 * response. Mirrors the OpenAI tool-use shape; see the upstream API
 * docs for the canonical definition.
 */
export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

/** OpenAI-compatible chat completion request. */
export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  top_p?: number;
  n?: number;
  max_tokens?: number;
  stream?: boolean;
  stop?: string | string[];
  presence_penalty?: number;
  frequency_penalty?: number;
  user?: string;
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: unknown;
  seed?: number;
}

/** One choice in a chat completion response. */
export interface ChatCompletionChoice {
  index: number;
  message: ChatMessage;
  finish_reason: string | null;
  logprobs?: unknown;
}

/** Token usage summary returned by the upstream. */
export interface ChatCompletionUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/** OpenAI-compatible chat completion response. */
export interface ChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage?: ChatCompletionUsage;
  system_fingerprint?: string;
}

/** OpenAI-compatible embeddings request. */
export interface EmbeddingsRequest {
  /** Model name to use for embeddings. Defaults to M3_MODEL when omitted. */
  model?: string;
  /**
   * Input text(s) to embed. Accepts either a single string or an
   * array of strings; the latter is the common case for batch
   * embedding.
   */
  input: string | string[];
  /** Optional end-user identifier for upstream abuse tracking. */
  user?: string;
}

/** A single embedding vector in the response. */
export interface EmbeddingVector {
  /** The index of this embedding in the input batch. */
  index: number;
  /** Always `"embedding"` for embedding responses. */
  object: string;
  /** The embedding vector (an array of floats). */
  embedding: number[];
}

/** Token usage for an embeddings call. */
export interface EmbeddingsUsage {
  prompt_tokens: number;
  total_tokens: number;
}

/** OpenAI-compatible embeddings response. */
export interface EmbeddingsResponse {
  object: string;
  data: EmbeddingVector[];
  model: string;
  usage: EmbeddingsUsage;
}

/** OpenAI-compatible embeddings request. */
export interface EmbeddingsRequest {
  /** Model name to use for embeddings. Defaults to M3_MODEL when omitted. */
  model?: string;
  /**
   * Input text(s) to embed. Accepts either a single string or an
   * array of strings; the latter is the common case for batch
   * embedding.
   */
  input: string | string[];
  /** Optional end-user identifier for upstream abuse tracking. */
  user?: string;
}

/** A single embedding vector in the response. */
export interface EmbeddingVector {
  /** The index of this embedding in the input batch. */
  index: number;
  /** Always `"embedding"` for embedding responses. */
  object: string;
  /** The embedding vector (an array of floats). */
  embedding: number[];
}

/** Token usage for an embeddings call. */
export interface EmbeddingsUsage {
  prompt_tokens: number;
  total_tokens: number;
}

/** OpenAI-compatible embeddings response. */
export interface EmbeddingsResponse {
  object: string;
  data: EmbeddingVector[];
  model: string;
  usage: EmbeddingsUsage;
}
export interface ClientOptions {
  config: Config;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  retryBackoffMs?: number;
}

/**
 * Type for the injectable sleep. Defaults to `setTimeout` so production
 * calls actually wait; tests pass a `Promise.resolve`-returning stub.
 */
type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Compose multiple `AbortSignal`s into a single signal that aborts when
 * any of the inputs aborts. Polyfill for `AbortSignal.any` (Node 20+) so
 * we can keep `engines.node` at `>=18` per the scaffold plan.
 */
function composeAbortSignals(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener(
      "abort",
      () => controller.abort(signal.reason),
      { once: true },
    );
  }
  return controller.signal;
}

/**
 * Strip anything that smells like an API key from a free-form string so
 * we never leak it via an error message. The pattern is conservative:
 * it covers the common `sk-…` shape used by MiniMax-style tokens.
 */
function redactSecret(input: string): string {
  return input.replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED]");
}

/**
 * Build a human-readable `MCP error <code>: <message>` style string and
 * truncate the embedded body. Used by `#throwForStatus` to construct
 * the thrown `McpError`.
 */
function buildUpstreamMessage(status: number, body: string): string {
  const safe = redactSecret(body);
  const truncated =
    safe.length > MAX_ERROR_BODY_CHARS
      ? `${safe.slice(0, MAX_ERROR_BODY_CHARS)}…`
      : safe;
  return `Upstream returned HTTP ${status}${truncated ? `: ${truncated}` : ""}`;
}

/**
 * HTTP client for the MiniMax M3 LLM API. See the module header for
 * the cross-cutting concerns this client owns.
 */
export class MiniMaxClient {
  readonly #config: Config;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: Sleep;
  readonly #retryBackoffMs: number;

  constructor(opts: ClientOptions) {
    this.#config = opts.config;
    // Strip any trailing slash so `baseUrl + path` joins cleanly.
    this.#baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#fetch = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#sleep = opts.sleep ?? defaultSleep;
    this.#retryBackoffMs = opts.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  }

  /**
   * Expose the resolved base URL (without trailing slash). Tests use
   * this to assert that the configured base was honored.
   */
  get baseUrl(): string {
    return this.#baseUrl;
  }

  /**
   * POST to `/chat/completions` with the supplied request body and
   * return the parsed response. Throws an `McpError` (from
   * `src/errors.ts`) on any non-2xx response or network failure.
   */
  async chatCompletion(
    request: ChatCompletionRequest,
    signal?: AbortSignal,
  ): Promise<ChatCompletionResponse> {
    const response = await this.#send(
      "POST",
      CHAT_COMPLETIONS_PATH,
      request,
      signal,
    );
    try {
      return (await response.json()) as ChatCompletionResponse;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      upstreamError(
        `Failed to parse upstream response as JSON: ${redactSecret(detail)}`,
        response.status,
      );
    }
  }

  /**
   * POST to `/chat/completions` with `stream: true` and return the raw
   * `Response` so the caller can read the SSE body as a stream. The
   * response is guaranteed to be 2xx — non-2xx responses throw an
   * `McpError` here, same as `chatCompletion`.
   *
   * Used by `handleChatStream` in `src/tools/chat.ts`.
   */
  async streamChatCompletion(
    request: ChatCompletionRequest,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.#send(
      "POST",
      CHAT_COMPLETIONS_PATH,
      { ...request, stream: true },
      signal,
    );
  }

  /**
   * POST to `/embeddings` and return the parsed embeddings
   * response. The M3 endpoint is OpenAI-compatible. The
   * `MINIMAX_EMBEDDING_ENABLED` config flag is *not* checked
   * here — gating is the tool layer's responsibility
   * (`src/tools/embed.ts`).
   */
  async embeddings(
    request: EmbeddingsRequest,
    signal?: AbortSignal,
  ): Promise<EmbeddingsResponse> {
    const response = await this.#send(
      "POST",
      EMBEDDINGS_PATH,
      request,
      signal,
    );
    try {
      return (await response.json()) as EmbeddingsResponse;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      upstreamError(
        `Failed to parse upstream embeddings response as JSON: ${redactSecret(detail)}`,
        response.status,
      );
    }
  }

  /**
   * Internal request helper. Performs auth, timeout, fetch, optional
   * 429 retry, and status checking — returning the raw `Response` for
   * the caller to parse. `chatCompletion` (JSON),
   * `streamChatCompletion` (SSE), and `embeddings` (JSON) are all
   * built on top of this.
   */
  async #send(
    method: string,
    path: string,
    body: unknown,
    externalSignal: AbortSignal | undefined,
  ): Promise<Response> {
    const url = `${this.#baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#config.MINIMAX_API_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    };

    // Per-request timeout, composed with any external abort signal.
    const timeoutController = new AbortController();
    const timeoutHandle = setTimeout(
      () => timeoutController.abort(new Error("Request timed out")),
      this.#config.REQUEST_TIMEOUT_MS,
    );

    const signal = externalSignal
      ? composeAbortSignals([externalSignal, timeoutController.signal])
      : timeoutController.signal;

    const init: RequestInit = {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    };

    let response: Response;
    try {
      response = await this.#fetch(url, init);
    } catch (e) {
      clearTimeout(timeoutHandle);
      // Network failure (fetch rejection, DNS, TCP reset, abort).
      const detail = e instanceof Error ? e.message : String(e);
      upstreamError(`Network failure calling ${url}: ${redactSecret(detail)}`);
    }
    clearTimeout(timeoutHandle);

    // Optional one-shot retry on 429.
    if (response.status === 429 && this.#config.RETRY_ON_429) {
      const retried = await this.#maybeRetry429(url, init, response);
      if (retried !== undefined) {
        response = retried;
      }
    }

    if (!response.ok) {
      await this.#throwForStatus(response);
    }

    return response;
  }

  /**
   * Sleep for the duration implied by the upstream's `Retry-After`
   * header (in seconds), or fall back to the configured backoff, then
   * re-issue the same request once. If the retry also fails with a
   * network error, surface it as `UpstreamError`.
   */
  async #maybeRetry429(
    url: string,
    init: RequestInit,
    original: Response,
  ): Promise<Response | undefined> {
    const retryAfter = original.headers.get("Retry-After");
    let waitMs = this.#retryBackoffMs;
    if (retryAfter !== null) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) {
        waitMs = seconds * 1000;
      }
    }
    if (waitMs >= 0) {
      await this.#sleep(waitMs);
    }
    try {
      return await this.#fetch(url, init);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      upstreamError(
        `Network failure during 429 retry to ${url}: ${redactSecret(detail)}`,
      );
    }
  }

  /**
   * Read the response body once and throw the appropriate `McpError`
   * variant. The body is consumed here (and only here) so callers see
   * a single, fully-formed error.
   */
  async #throwForStatus(response: Response): Promise<never> {
    const status = response.status;
    let text = "";
    try {
      text = await response.text();
    } catch {
      // Body may be unreadable on a closed/aborted stream; ignore.
    }
    const message = buildUpstreamMessage(status, text);
    const data: ErrorData = { category: categoryForStatus(status), message };
    if (status !== 400 && status !== 422) {
      data.upstreamStatus = status;
    }

    if (status === 401 || status === 403) {
      authenticationRequired(message, status);
    }
    if (status === 429) {
      rateLimited(message, 429);
    }
    if (status >= 500 && status <= 599) {
      upstreamError(message, status);
    }
    if (status >= 400 && status <= 499) {
      invalidRequest(message);
    }
    // Anything else (1xx, 3xx that fetch followed but ended up non-ok)
    // is unexpected; surface as UpstreamError with the status attached.
    upstreamError(message, status);
  }
}

/**
 * Map an HTTP status to the canonical `ErrorCategory` string. Kept as
 * a free function so the test suite can pin the mapping table without
 * instantiating a client.
 */
function categoryForStatus(status: number): ErrorData["category"] {
  if (status === 401 || status === 403) return "AuthenticationRequired";
  if (status === 429) return "RateLimited";
  if (status >= 500) return "UpstreamError";
  if (status >= 400) return "InvalidRequest";
  return "UpstreamError";
}

// Re-export `ErrorCode` and `McpError` from the SDK so consumers of
// this module can write `import { ErrorCode, McpError } from "./client.js"`
// without taking a second dependency on the SDK package.
export { ErrorCode, McpError };
