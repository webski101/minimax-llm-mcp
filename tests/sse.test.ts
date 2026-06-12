import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { startSSEServer, type SSEServerHandle } from "../src/transports/sse.js";

// --- Test helpers ---------------------------------------------------------

/**
 * Minimal HTTP GET that resolves with the response's status and
 * headers, plus a `close()` to cancel the body stream. We use
 * built-in `fetch` (Node 18+) because it has a cleaner abort
 * story than raw `http.request` for streaming responses.
 */
function headRequest(
  url: string,
  timeoutMs = 5000,
): Promise<{
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array>;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { method: "GET", signal: controller.signal }).then(
    async (res) => {
      clearTimeout(timer);
      return {
        status: res.status,
        headers: res.headers,
        body: res.body ?? new ReadableStream({
          start(c) {
            c.close();
          },
        }),
      };
    },
  );
}

// --- Tests ----------------------------------------------------------------

describe("SSE transport — GET /sse", () => {
  let handle: SSEServerHandle | undefined;

  beforeEach(() => {
    handle = undefined;
  });
  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
  });

  it("returns 200 with Content-Type text/event-stream on an ephemeral port", async () => {
    const config = loadConfig({
      MINIMAX_API_KEY: "test-key-do-not-log",
    } as unknown as NodeJS.ProcessEnv);

    handle = await startSSEServer(config, { host: "127.0.0.1", port: 0 });
    expect(handle.port).toBeGreaterThan(0);

    const url = `http://127.0.0.1:${handle.port}/sse`;
    const { status, headers, body } = await headRequest(url);

    // Per the parent plan AC-3 and the SDK's `SSEServerTransport`,
    // GET /sse returns 200 with `Content-Type: text/event-stream`.
    expect(status).toBe(200);

    const contentType = headers.get("content-type");
    expect(typeof contentType).toBe("string");
    expect(String(contentType).toLowerCase()).toMatch(/text\/event-stream/);

    // The SDK also sets `Cache-Control: no-cache` and
    // `Connection: keep-alive` for SSE. These are not strictly
    // required by the parent plan but are part of the
    // canonical SSE contract.
    expect(String(headers.get("cache-control") ?? "").toLowerCase()).toContain(
      "no-cache",
    );

    // Cancel the body so the connection closes cleanly and
    // the afterEach `close()` doesn't have to wait for the
    // default keep-alive timeout. We don't need to read the
    // SSE body for this test — the headers are sufficient
    // proof that the endpoint is wired up.
    await body.cancel();
  });
  it("reports the host:port the listener is bound to", async () => {
    const config = loadConfig({
      MINIMAX_API_KEY: "test-key-do-not-log",
    } as unknown as NodeJS.ProcessEnv);

    handle = await startSSEServer(config, { host: "127.0.0.1", port: 0 });
    expect(handle.host).toBe("127.0.0.1");
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.port).toBeLessThan(65536);
  });

  it("responds 200 to a /healthz ping (smoke check the app is up)", async () => {
    const config = loadConfig({
      MINIMAX_API_KEY: "test-key-do-not-log",
    } as unknown as NodeJS.ProcessEnv);

    handle = await startSSEServer(config, { host: "127.0.0.1", port: 0 });
    const url = `http://127.0.0.1:${handle.port}/healthz`;
    const { status, headers, body } = await headRequest(url);
    expect(status).toBe(200);
    expect(String(headers.get("content-type") ?? "").toLowerCase()).toMatch(
      /application\/json/,
    );
    // Drain the body so the connection is cleanly closed.
    await body.cancel();
  });
});
