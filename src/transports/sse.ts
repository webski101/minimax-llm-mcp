// SSE transport for the MCP server.
//
// `startSSEServer` boots the MCP server over HTTP+SSE using Express
// 4.x, the canonical pattern from the MCP SDK. Two endpoints are
// exposed:
//   - `GET  /sse`     — the client opens an SSE stream; the server
//                        sends the initial session info and routes
//                        subsequent messages through the stream.
//   - `POST /messages` — the client posts a JSON-RPC request; the
//                        server routes it to the right transport
//                        via the `sessionId` query parameter.
//
// The `SSEServerTransport` is one-shot per session: each `GET /sse`
// creates a fresh transport and registers it in a per-process map
// keyed by `sessionId`. `POST /messages?sessionId=…` looks up the
// map and delegates. When the SSE stream closes (the underlying
// response emits `close`), the map entry is removed.
//
// Per the parent plan AC-3:
//   - `createSSEServer(config)` returns the configured Express
//     app. The shape is exported so tests can `app.listen(0)` to
//     pick an ephemeral port.
//   - `startSSEServer(config, options?)` binds the app to a host
//     and port and resolves once the listener is ready. The
//     returned handle exposes the underlying `http.Server` for
//     graceful shutdown.
//   - `GET /sse` returns `200` with `Content-Type: text/event-stream`
//     (the SDK's transport `start()` writes those headers).

import express, { type Express, type Request, type Response } from "express";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Config } from "../config.js";
import { createServer } from "../server.js";

/** Default hostname to bind to. Localhost only — never `0.0.0.0`. */
const DEFAULT_SSE_HOST = "127.0.0.1";

/** Default port to bind to. `0` lets the OS pick an ephemeral port. */
const DEFAULT_SSE_PORT = 0;

/** Path the client connects to for the SSE stream. */
export const SSE_PATH = "/sse";

/** Path the client posts JSON-RPC messages to. */
export const SSE_MESSAGES_PATH = "/messages";

/** Options for `startSSEServer`. */
export interface StartSSEServerOptions {
  /** Hostname to bind to. Defaults to `127.0.0.1`. */
  host?: string;
  /** TCP port to bind to. Defaults to `0` (ephemeral). */
  port?: number;
}

/**
 * A live SSE server: the Express app, the underlying `http.Server`,
 * the host:port the listener is bound to, and a `close()` for
 * graceful shutdown. Returned by `startSSEServer`.
 */
export interface SSEServerHandle {
  app: Express;
  httpServer: HttpServer;
  host: string;
  port: number;
  close(): Promise<void>;
}

/**
 * Build the configured Express app for SSE+MCP. The app is ready
 * to be passed to `app.listen(...)` (or `createHttpServer(app).listen(...)`).
 * `GET /sse` opens a new MCP session; `POST /messages` is the
 * JSON-RPC message endpoint. The session map is per-app (not
 * module-level), so multiple `createSSEServer` calls in the same
 * process don't share state.
 */
export function createSSEServer(config: Config): Express {
  // The SDK's `createMcpExpressApp` returns a plain Express app
  // pre-wired with `express.json()` (for POST /messages bodies) and
  // DNS-rebinding protection (so a malicious site can't reach the
  // localhost server via a rebinding attack). The default host is
  // `127.0.0.1`, which is what we bind to.
  const app: Express = createMcpExpressApp({ host: "127.0.0.1" });

  // Per-app session map. Each `GET /sse` creates a new
  // `SSEServerTransport` and stores it here; `POST /messages?sessionId=…`
  // looks it up.
  const sessions = new Map<string, SSEServerTransport>();
  // The high-level `McpServer` we connect each transport to.
  // We use the high-level wrapper (not `.server`) because
  // `McpServer.connect(transport)` does the right thing for
  // both `stdio` and `sse` transports — the underlying
  // `Server.connect(transport)` calls `transport.start()`
  // internally, which writes the SSE headers and sends the
  // initial `endpoint:` event.
  const mcpServer = createServer(config);

  app.get(SSE_PATH, async (_req: Request, res: Response) => {
    // The SDK's SSEServerTransport writes the SSE headers
    // (`Content-Type: text/event-stream`, `Cache-Control: no-cache`,
    // `Connection: keep-alive`) when `start()` is called.
    const transport = new SSEServerTransport(SSE_MESSAGES_PATH, res);

    // `transport.sessionId` is set in the constructor; capture it
    // now so the on-close handler can look up the right entry.
    const sessionId = transport.sessionId;
    sessions.set(sessionId, transport);

    // Clean up the session map when the client disconnects.
    res.on("close", () => {
      sessions.delete(sessionId);
    });

    // `McpServer.connect(transport)` (the high-level) sets up
    // message dispatch AND calls `transport.start()` internally,
    // which writes the SSE headers (`Content-Type:
    // text/event-stream`, `Cache-Control: no-cache`,
    // `Connection: keep-alive`) and sends the initial
    // `endpoint:` event. The promise resolves once the headers
    // are flushed, at which point the test client can read the
    // response.
    await mcpServer.connect(transport);
  });

  app.post(SSE_MESSAGES_PATH, async (req: Request, res: Response) => {
    const sessionIdRaw = req.query.sessionId;
    const sessionId =
      typeof sessionIdRaw === "string"
        ? sessionIdRaw
        : Array.isArray(sessionIdRaw) && typeof sessionIdRaw[0] === "string"
          ? sessionIdRaw[0]
          : undefined;
    if (sessionId === undefined) {
      res.status(400).json({ error: "Missing sessionId query parameter" });
      return;
    }
    const transport = sessions.get(sessionId);
    if (!transport) {
      res.status(404).json({ error: `Unknown sessionId: ${sessionId}` });
      return;
    }
    // The SDK reads the JSON body, dispatches it to the
    // connected `McpServer`, and writes the response. We pass
    // `req.body` (already parsed by `express.json()`) to avoid
    // a second read of the request stream.
    await transport.handlePostMessage(
      req as unknown as Parameters<typeof transport.handlePostMessage>[0],
      res as unknown as Parameters<typeof transport.handlePostMessage>[1],
      req.body,
    );
  });

  // Health endpoint for tests and ops. Not part of the MCP
  // contract; deliberately not advertised in `listTools` output.
  app.get("/healthz", (_req: Request, res: Response) => {
    res.status(200).json({ ok: true, sessions: sessions.size });
  });

  return app;
}

/**
 * Build the SSE app and bind it to a host:port. Resolves once
 * the listener is ready. The returned handle exposes the
 * underlying `http.Server` for graceful shutdown.
 */
export function startSSEServer(
  config: Config,
  options: StartSSEServerOptions = {},
): Promise<SSEServerHandle> {
  const host = options.host ?? DEFAULT_SSE_HOST;
  const port = options.port ?? DEFAULT_SSE_PORT;
  const app = createSSEServer(config);
  // `createServer` is imported as `createHttpServer` above to
  // avoid colliding with the MCP `createServer` from
  // `src/server.ts`.
  const httpServer = createHttpServer(app);
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => {
      httpServer.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      httpServer.removeListener("error", onError);
      const addr = httpServer.address() as AddressInfo | null;
      if (addr === null) {
        reject(new Error("HTTP server has no bound address"));
        return;
      }
      resolve({
        app,
        httpServer,
        host: addr.address,
        port: addr.port,
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            // SSE connections are long-lived. The default
            // `httpServer.close()` waits for every active
            // connection to finish on its own, which means
            // tests that hold an SSE connection open would
            // hang in the afterEach hook. `closeAllConnections()`
            // (Node 18.2+) forcibly drops every open socket,
            // which lets `close()` proceed immediately. The
            // `closeAllConnections` call is a no-op when there
            // are no active connections.
            const maybeAll = (
              httpServer as HttpServer & {
                closeAllConnections?: () => void;
              }
            ).closeAllConnections;
            if (typeof maybeAll === "function") {
              maybeAll.call(httpServer);
            }
            httpServer.close((err) => {
              if (err) {
                closeReject(err);
                return;
              }
              closeResolve();
            });
          }),
      });
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(port, host);
  });
}

/**
 * Optional helper for tests that want a per-call ID. Not
 * currently used (the SDK's SSEServerTransport assigns its own
 * sessionId in the constructor), but exported for completeness.
 */
export function newSessionId(): string {
  return randomUUID();
}

// Re-export the express module so the binary entry point can
// keep a single import for both transports.
export { express };
