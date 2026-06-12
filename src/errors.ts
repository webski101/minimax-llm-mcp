// Uniform MCP error model for minimax-llm-mcp.
//
// Per the parent plan (AC-8): every error thrown from the server's tool
// implementations must be an `McpError` carrying the appropriate MCP spec
// `code` and a structured `data` payload that identifies the error
// category, the upstream HTTP status (if applicable), and an operator-
// facing message. The `message` field on the `McpError` is also the
// `data.message` — the two are kept in sync so that clients that only
// inspect `error.message` still see the same human-readable string.

import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

/**
 * The four error categories recognized by the server. These names are
 * the canonical strings embedded in `ErrorData.category` and in the
 * `McpError.message` prefix; clients are expected to switch on
 * `data.category` (or, in transports that only expose `code`, on the
 * mapping documented next to each factory below).
 */
export const ErrorCategory = {
  AuthenticationRequired: "AuthenticationRequired",
  RateLimited: "RateLimited",
  UpstreamError: "UpstreamError",
  InvalidRequest: "InvalidRequest",
} as const;

export type ErrorCategory =
  (typeof ErrorCategory)[keyof typeof ErrorCategory];

/**
 * Structured payload attached to every error this module throws. Lives
 * on `McpError.data`.
 */
export interface ErrorData {
  category: ErrorCategory;
  upstreamStatus?: number;
  message: string;
}

/**
 * Map each `ErrorCategory` to the JSON-RPC / MCP spec `ErrorCode` the
 * SDK exposes. The mapping is intentionally stable: clients can rely on
 * these numeric codes even when they don't read `data.category`.
 */
const CATEGORY_TO_CODE: Record<ErrorCategory, ErrorCode> = {
  [ErrorCategory.AuthenticationRequired]: ErrorCode.InvalidRequest,
  [ErrorCategory.RateLimited]: ErrorCode.InternalError,
  [ErrorCategory.UpstreamError]: ErrorCode.InternalError,
  [ErrorCategory.InvalidRequest]: ErrorCode.InvalidRequest,
};

/**
 * Build the `ErrorData` payload for a given category, message, and
 * optional upstream HTTP status. `upstreamStatus` is omitted from the
 * payload (instead of being set to `undefined`) when it is not supplied,
 * so the resulting object is a clean, JSON-serializable record.
 */
function buildData(
  category: ErrorCategory,
  message: string,
  upstreamStatus?: number,
): ErrorData {
  const data: ErrorData = { category, message };
  if (typeof upstreamStatus === "number") {
    data.upstreamStatus = upstreamStatus;
  }
  return data;
}

/**
 * Throw an `McpError` with `code = InvalidRequest` and
 * `data.category = "AuthenticationRequired"`. The optional
 * `upstreamStatus` is the HTTP status from the upstream API (typically
 * 401 or 403).
 */
export function authenticationRequired(
  message: string,
  upstreamStatus?: number,
): never {
  throw new McpError(
    CATEGORY_TO_CODE[ErrorCategory.AuthenticationRequired],
    message,
    buildData(ErrorCategory.AuthenticationRequired, message, upstreamStatus),
  );
}

/**
 * Throw an `McpError` with `code = InternalError` and
 * `data.category = "RateLimited"`. The optional `upstreamStatus` is
 * typically 429.
 */
export function rateLimited(
  message: string,
  upstreamStatus?: number,
): never {
  throw new McpError(
    CATEGORY_TO_CODE[ErrorCategory.RateLimited],
    message,
    buildData(ErrorCategory.RateLimited, message, upstreamStatus),
  );
}

/**
 * Throw an `McpError` with `code = InternalError` and
 * `data.category = "UpstreamError"`. Used for 5xx responses and for
 * network-level failures (fetch rejections, aborts, malformed bodies).
 */
export function upstreamError(
  message: string,
  upstreamStatus?: number,
): never {
  throw new McpError(
    CATEGORY_TO_CODE[ErrorCategory.UpstreamError],
    message,
    buildData(ErrorCategory.UpstreamError, message, upstreamStatus),
  );
}

/**
 * Throw an `McpError` with `code = InvalidRequest` and
 * `data.category = "InvalidRequest"`. Used for client-side validation
 * failures that are not tied to an upstream HTTP response.
 */
export function invalidRequest(message: string): never {
  throw new McpError(
    CATEGORY_TO_CODE[ErrorCategory.InvalidRequest],
    message,
    buildData(ErrorCategory.InvalidRequest, message),
  );
}
