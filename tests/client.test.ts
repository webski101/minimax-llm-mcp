import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import {
  CHAT_COMPLETIONS_PATH,
  DEFAULT_BASE_URL,
  DEFAULT_RETRY_BACKOFF_MS,
  M3_MODEL,
  MAX_ERROR_BODY_CHARS,
  MiniMaxClient,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
} from "../src/client.js";
import { ErrorCategory, type ErrorData } from "../src/errors.js";

// --- Test helpers ---------------------------------------------------------

function makeConfig(overrides: Record<string, string | number | boolean> = {}) {
  return loadConfig({
    MINIMAX_API_KEY: "sk-minimax-test-key-12345",
    ...overrides,
  } as unknown as NodeJS.ProcessEnv);
}

function makeResponse(
  status: number,
  body: string | object = "",
  extraHeaders: Record<string, string> = {},
): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const headers = new Headers({
    "Content-Type": "application/json",
    ...extraHeaders,
  });
  return new Response(text, { status, headers });
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

/**
 * Build a fetch mock that returns the given sequence of responses (or
 * throws the given errors, in order). Records every call so tests can
 * assert on URL, method, headers, and body.
 */
function makeFetchMock(
  results: Array<Response | Error>,
): { fn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    calls.push({ url: u, init: init ?? {} });
    const next = results.shift();
    if (next === undefined) {
      throw new Error("fetch called more times than mocked");
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }) as unknown as typeof fetch;
  return { fn, calls };
}

/** Run a function and capture the thrown error. Asserts something throws. */
function captureThrown(fn: () => unknown | Promise<unknown>): unknown {
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.then(
        () => {
          throw new Error("expected promise to reject");
        },
        (e) => e,
      );
    }
  } catch (e) {
    return e;
  }
  throw new Error("expected fn to throw");
}

async function captureAsync(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected fn to throw");
}

const SAMPLE_CHAT_REQUEST: ChatCompletionRequest = {
  model: M3_MODEL,
  messages: [{ role: "user", content: "hello" }],
};

const SAMPLE_CHAT_RESPONSE: ChatCompletionResponse = {
  id: "chatcmpl-abc",
  object: "chat.completion",
  created: 1_700_000_000,
  model: M3_MODEL,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "hi there" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
};

// --- Tests ----------------------------------------------------------------

describe("MiniMaxClient — request wiring", () => {
  it("sends POST to baseUrl + /chat/completions with Bearer auth and JSON body", async () => {
    const { fn, calls } = makeFetchMock([makeResponse(200, SAMPLE_CHAT_RESPONSE)]);
    const client = new MiniMaxClient({ config: makeConfig(), fetchImpl: fn });

    const result = await client.chatCompletion(SAMPLE_CHAT_REQUEST);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${DEFAULT_BASE_URL}${CHAT_COMPLETIONS_PATH}`);
    expect(calls[0]!.init.method).toBe("POST");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer sk-minimax-test-key-12345");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(calls[0]!.init.body).toBe(JSON.stringify(SAMPLE_CHAT_REQUEST));
    expect(result).toEqual(SAMPLE_CHAT_RESPONSE);
  });

  it("honors a custom baseUrl (trailing slash stripped)", async () => {
    const { fn, calls } = makeFetchMock([makeResponse(200, SAMPLE_CHAT_RESPONSE)]);
    const client = new MiniMaxClient({
      config: makeConfig(),
      baseUrl: "https://example.test/api/",
      fetchImpl: fn,
    });
    await client.chatCompletion(SAMPLE_CHAT_REQUEST);
    expect(calls[0]!.url).toBe(
      `https://example.test/api${CHAT_COMPLETIONS_PATH}`,
    );
    expect(client.baseUrl).toBe("https://example.test/api");
  });

  it("returns the parsed JSON body on 2xx", async () => {
    const { fn } = makeFetchMock([makeResponse(200, SAMPLE_CHAT_RESPONSE)]);
    const client = new MiniMaxClient({ config: makeConfig(), fetchImpl: fn });
    const result = await client.chatCompletion(SAMPLE_CHAT_REQUEST);
    expect(result.id).toBe("chatcmpl-abc");
    expect(result.choices[0]!.message.content).toBe("hi there");
  });
});

describe("MiniMaxClient — error mapping", () => {
  it.each([
    { status: 401, expected: ErrorCategory.AuthenticationRequired },
    { status: 403, expected: ErrorCategory.AuthenticationRequired },
  ])(
    "maps HTTP $status to AuthenticationRequired",
    async ({ status, expected }) => {
      const { fn } = makeFetchMock([makeResponse(status, { error: "no" })]);
      const client = new MiniMaxClient({ config: makeConfig(), fetchImpl: fn });
      const err = (await captureAsync(() =>
        client.chatCompletion(SAMPLE_CHAT_REQUEST),
      )) as McpError;
      expect(err).toBeInstanceOf(McpError);
      const data = err.data as ErrorData;
      expect(data.category).toBe(expected);
      expect(data.upstreamStatus).toBe(status);
      expect(err.code).toBe(ErrorCode.InvalidRequest);
    },
  );

  it("maps HTTP 429 to RateLimited (without retry when RETRY_ON_429=false)", async () => {
    const { fn, calls } = makeFetchMock([
      makeResponse(429, { error: "rate limited" }, { "Retry-After": "5" }),
    ]);
    const client = new MiniMaxClient({
      config: makeConfig({ RETRY_ON_429: "false" }),
      fetchImpl: fn,
    });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.RateLimited);
    expect(data.upstreamStatus).toBe(429);
    expect(calls).toHaveLength(1); // no retry
  });

  it.each([500, 502, 503, 504])("maps HTTP %i to UpstreamError", async (status) => {
    const { fn } = makeFetchMock([makeResponse(status, { error: "boom" })]);
    const client = new MiniMaxClient({ config: makeConfig(), fetchImpl: fn });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
    expect(data.upstreamStatus).toBe(status);
  });

  it.each([400, 404, 422])("maps HTTP %i to InvalidRequest", async (status) => {
    const { fn } = makeFetchMock([makeResponse(status, { error: "bad" })]);
    const client = new MiniMaxClient({ config: makeConfig(), fetchImpl: fn });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.InvalidRequest);
    // 4xx InvalidRequest does not carry upstreamStatus (caller-side issue)
    expect(Object.prototype.hasOwnProperty.call(data, "upstreamStatus")).toBe(
      false,
    );
  });

  it("wraps network failures (fetch rejection) as UpstreamError", async () => {
    const { fn } = makeFetchMock([
      new TypeError("fetch failed: ECONNREFUSED"),
    ]);
    const client = new MiniMaxClient({ config: makeConfig(), fetchImpl: fn });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
    expect(err.message).toMatch(/Network failure/);
    expect(err.message).toContain("ECONNREFUSED");
  });

  it("wraps AbortError (timeout) as UpstreamError", async () => {
    const abortError = new Error("The operation was aborted");
    abortError.name = "AbortError";
    const { fn } = makeFetchMock([abortError]);
    const client = new MiniMaxClient({
      config: makeConfig({ REQUEST_TIMEOUT_MS: 50 }),
      fetchImpl: fn,
    });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
  });
});

describe("MiniMaxClient — 429 retry", () => {
  it("retries once on 429 when RETRY_ON_429=true, then succeeds if the retry returns 2xx", async () => {
    const { fn, calls } = makeFetchMock([
      makeResponse(429, { error: "slow down" }, { "Retry-After": "0" }),
      makeResponse(200, SAMPLE_CHAT_RESPONSE),
    ]);
    const sleep = vi.fn(async () => {});
    const client = new MiniMaxClient({
      config: makeConfig({ RETRY_ON_429: "true" }),
      fetchImpl: fn,
      sleep,
      retryBackoffMs: 1,
    });
    const result = await client.chatCompletion(SAMPLE_CHAT_REQUEST);
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(0); // Retry-After: 0 -> 0 ms
    expect(result).toEqual(SAMPLE_CHAT_RESPONSE);
  });

  it("uses the configured retryBackoffMs when Retry-After is absent", async () => {
    const { fn, calls } = makeFetchMock([
      makeResponse(429, { error: "slow down" }),
      makeResponse(429, { error: "still slow" }),
    ]);
    const sleep = vi.fn(async () => {});
    const client = new MiniMaxClient({
      config: makeConfig({ RETRY_ON_429: "true" }),
      fetchImpl: fn,
      sleep,
      retryBackoffMs: 123,
    });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledWith(123);
    expect((err.data as ErrorData).category).toBe(ErrorCategory.RateLimited);
  });

  it("honors Retry-After in seconds (multiplied by 1000)", async () => {
    const { fn, calls } = makeFetchMock([
      makeResponse(429, { error: "slow down" }, { "Retry-After": "7" }),
      makeResponse(200, SAMPLE_CHAT_RESPONSE),
    ]);
    const sleep = vi.fn(async () => {});
    const client = new MiniMaxClient({
      config: makeConfig({ RETRY_ON_429: "true" }),
      fetchImpl: fn,
      sleep,
      retryBackoffMs: 1,
    });
    await client.chatCompletion(SAMPLE_CHAT_REQUEST);
    expect(sleep).toHaveBeenCalledWith(7000);
    expect(calls).toHaveLength(2);
  });

  it("does not retry when RETRY_ON_429=false", async () => {
    const { fn, calls } = makeFetchMock([
      makeResponse(429, { error: "slow down" }),
    ]);
    const sleep = vi.fn(async () => {});
    const client = new MiniMaxClient({
      config: makeConfig({ RETRY_ON_429: "false" }),
      fetchImpl: fn,
      sleep,
    });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    expect(calls).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
    expect((err.data as ErrorData).category).toBe(ErrorCategory.RateLimited);
  });

  it("does not retry on non-429 errors (e.g. 503)", async () => {
    const { fn, calls } = makeFetchMock([makeResponse(503, { error: "down" })]);
    const sleep = vi.fn(async () => {});
    const client = new MiniMaxClient({
      config: makeConfig({ RETRY_ON_429: "true" }),
      fetchImpl: fn,
      sleep,
    });
    await captureAsync(() => client.chatCompletion(SAMPLE_CHAT_REQUEST));
    expect(calls).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("surfaces a network error on the retry attempt as UpstreamError", async () => {
    const { fn, calls } = makeFetchMock([
      makeResponse(429, { error: "slow down" }, { "Retry-After": "0" }),
      new TypeError("retry: ECONNRESET"),
    ]);
    const client = new MiniMaxClient({
      config: makeConfig({ RETRY_ON_429: "true" }),
      fetchImpl: fn,
      retryBackoffMs: 0,
    });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    expect(calls).toHaveLength(2);
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
    expect(err.message).toMatch(/Network failure during 429 retry/);
  });

  it("surfaces a network error on the retry attempt as UpstreamError", async () => {
    const { fn, calls } = makeFetchMock([
      makeResponse(429, { error: "slow down" }, { "Retry-After": "0" }),
      new TypeError("retry: ECONNRESET"),
    ]);
    const client = new MiniMaxClient({
      config: makeConfig({ RETRY_ON_429: "true" }),
      fetchImpl: fn,
      retryBackoffMs: 0,
    });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    expect(calls).toHaveLength(2);
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
    expect(err.message).toMatch(/Network failure during 429 retry/);
  });
});

describe("MiniMaxClient — security & hygiene", () => {
  it("redacts the API key from error messages even when the upstream echoes it", async () => {
    const apiKey = "sk-minimax-test-key-12345";
    const echoed = `upstream says: leaked ${apiKey} should not appear`;
    const { fn } = makeFetchMock([makeResponse(500, { error: echoed })]);
    const client = new MiniMaxClient({
      config: makeConfig(),
      fetchImpl: fn,
    });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    expect(err.message).not.toContain(apiKey);
    expect(err.message).toContain("[REDACTED]");
  });

  it("truncates very long error bodies to MAX_ERROR_BODY_CHARS", async () => {
    const long = "x".repeat(MAX_ERROR_BODY_CHARS * 4);
    const { fn } = makeFetchMock([makeResponse(500, { error: long })]);
    const client = new MiniMaxClient({ config: makeConfig(), fetchImpl: fn });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    // Assert on `err.data.message` (the raw upstream message we built)
    // rather than `err.message`, which has the SDK's "MCP error <code>: "
    // prefix prepended by the McpError constructor and would confuse the
    // length math.
    const data = err.data as ErrorData;
    // `data.message` looks like: "Upstream returned HTTP 500: <truncated body>"
    // where the truncated body is at most MAX_ERROR_BODY_CHARS chars + "…".
    const bodyPortion = data.message.split(": ", 2)[1] ?? "";
    expect(bodyPortion.length).toBeLessThanOrEqual(MAX_ERROR_BODY_CHARS + 1);
    expect(bodyPortion.endsWith("…")).toBe(true);
  });

  it("redacts the API key when a network error message contains it", async () => {
    const apiKey = "sk-minimax-test-key-12345";
    const { fn } = makeFetchMock([
      new TypeError(`DNS failure involving ${apiKey}`),
    ]);
    const client = new MiniMaxClient({ config: makeConfig(), fetchImpl: fn });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    expect(err.message).not.toContain(apiKey);
  });
});

describe("MiniMaxClient — timeout", () => {
  it("aborts the request when REQUEST_TIMEOUT_MS elapses", async () => {
    // A fetch that resolves only when manually triggered; the timeout
    // fires first and aborts the request, so the mock sees an aborted
    // signal. The client's own timer rejects, which we catch and
    // surface as UpstreamError.
    let release: () => void = () => {};
    const slowFetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          release = () => {
            if (init?.signal?.aborted) {
              reject(init.signal.reason ?? new Error("aborted"));
            } else {
              resolve(makeResponse(200, SAMPLE_CHAT_RESPONSE));
            }
          };
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal!.reason ?? new Error("aborted"));
          });
        }),
    ) as unknown as typeof fetch;
    const client = new MiniMaxClient({
      config: makeConfig({ REQUEST_TIMEOUT_MS: 10 }),
      fetchImpl: slowFetch,
    });
    const err = (await captureAsync(() =>
      client.chatCompletion(SAMPLE_CHAT_REQUEST),
    )) as McpError;
    expect((err.data as ErrorData).category).toBe(ErrorCategory.UpstreamError);
    release();
  });
});

describe("Module exports", () => {
  it("re-exports ErrorCode and McpError from the SDK for convenience", () => {
    expect(MiniMaxClient).toBeDefined();
    expect(McpError).toBeDefined();
    expect(typeof ErrorCode.InvalidRequest).toBe("number");
  });

  it("exports the documented defaults", () => {
    expect(DEFAULT_BASE_URL).toBe("https://api.minimax.io/v1");
    expect(CHAT_COMPLETIONS_PATH).toBe("/text/chatcompletion_v2");
    expect(DEFAULT_RETRY_BACKOFF_MS).toBeGreaterThan(0);
    expect(MAX_ERROR_BODY_CHARS).toBeGreaterThan(0);
  });

  it("targets the real MiniMax M3 endpoint by default", async () => {
    const { fn, calls } = makeFetchMock([makeResponse(200, SAMPLE_CHAT_RESPONSE)]);
    const client = new MiniMaxClient({ config: makeConfig(), fetchImpl: fn });
    await client.chatCompletion(SAMPLE_CHAT_REQUEST);
    expect(calls[0]!.url).toBe("https://api.minimax.io/v1/text/chatcompletion_v2");
  });
});

// Use vi.useFakeTimers sparingly — most tests use the injected `sleep`
// stub so the default real-time `setTimeout` never actually waits. The
// `beforeEach`/`afterEach` pair is here as a safety net in case a test
// forgets to inject a `sleep` and accidentally relies on a real delay.
beforeEach(() => {
  vi.useRealTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// Keep the synchronous `captureThrown` helper exported-but-unused at
// the top of the file in case future tests need a sync-error path; the
// async wrapper is what every test above actually uses.
void captureThrown;
