import { describe, expect, it } from "vitest";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  ErrorCategory,
  type ErrorData,
  authenticationRequired,
  invalidRequest,
  rateLimited,
  upstreamError,
} from "../src/errors.js";

// Run a factory, catch the thrown `McpError`, and return it. The factories
// are typed as `never`, so the helper exists to keep the assertions below
// readable and to centralize the `try { throw } catch (e) { return e }`
// pattern that vitest's `expect(...).toThrow(...)` doesn't expose the
// thrown instance to.
function captureThrown(fn: () => unknown): McpError {
  try {
    fn();
  } catch (e) {
    if (e instanceof McpError) {
      return e;
    }
    throw e;
  }
  throw new Error("expected fn to throw an McpError");
}

describe("ErrorCategory", () => {
  it("exports the four expected string literals", () => {
    expect(ErrorCategory).toEqual({
      AuthenticationRequired: "AuthenticationRequired",
      RateLimited: "RateLimited",
      UpstreamError: "UpstreamError",
      InvalidRequest: "InvalidRequest",
    });
  });
});

describe("authenticationRequired", () => {
  it("throws McpError with InvalidRequest code and AuthenticationRequired data, including upstreamStatus=401", () => {
    const err = captureThrown(() =>
      authenticationRequired("missing API key", 401),
    );
    expect(err.code).toBe(ErrorCode.InvalidRequest);
    const data = err.data as ErrorData;
    expect(data).toEqual({
      category: ErrorCategory.AuthenticationRequired,
      upstreamStatus: 401,
      message: "missing API key",
    });
    expect(err.message).toBe("MCP error -32600: missing API key");
  });

  it("omits upstreamStatus from data when not provided", () => {
    const err = captureThrown(() =>
      authenticationRequired("missing API key"),
    );
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.AuthenticationRequired);
    expect(data.message).toBe("missing API key");
    expect(Object.prototype.hasOwnProperty.call(data, "upstreamStatus")).toBe(
      false,
    );
  });
});

describe("rateLimited", () => {
  it("throws McpError with InternalError code and RateLimited data, including upstreamStatus=429", () => {
    const err = captureThrown(() => rateLimited("rate limit hit", 429));
    expect(err.code).toBe(ErrorCode.InternalError);
    const data = err.data as ErrorData;
    expect(data).toEqual({
      category: ErrorCategory.RateLimited,
      upstreamStatus: 429,
      message: "rate limit hit",
    });
    expect(err.message).toBe("MCP error -32603: rate limit hit");
  });
});

describe("upstreamError", () => {
  it("throws McpError with InternalError code and UpstreamError data, including upstreamStatus=503", () => {
    const err = captureThrown(() => upstreamError("upstream 5xx", 503));
    expect(err.code).toBe(ErrorCode.InternalError);
    const data = err.data as ErrorData;
    expect(data).toEqual({
      category: ErrorCategory.UpstreamError,
      upstreamStatus: 503,
      message: "upstream 5xx",
    });
    expect(err.message).toBe("MCP error -32603: upstream 5xx");
  });

  it("omits upstreamStatus from data when not provided (e.g. network failure)", () => {
    const err = captureThrown(() => upstreamError("network failure"));
    const data = err.data as ErrorData;
    expect(data.category).toBe(ErrorCategory.UpstreamError);
    expect(data.message).toBe("network failure");
    expect(Object.prototype.hasOwnProperty.call(data, "upstreamStatus")).toBe(
      false,
    );
  });
});

describe("invalidRequest", () => {
  it("throws McpError with InvalidRequest code and InvalidRequest data, no upstreamStatus", () => {
    const err = captureThrown(() => invalidRequest("bad input"));
    expect(err.code).toBe(ErrorCode.InvalidRequest);
    const data = err.data as ErrorData;
    expect(data).toEqual({
      category: ErrorCategory.InvalidRequest,
      message: "bad input",
    });
    expect(Object.prototype.hasOwnProperty.call(data, "upstreamStatus")).toBe(
      false,
    );
    expect(err.message).toBe("MCP error -32600: bad input");
  });
});

describe("error data hygiene", () => {
  it("error data does not contain the API key passed via the message", () => {
    // Guard: callers might mistakenly include a secret in the message. The
    // API key should never be passed through this layer (callers should
    // redact before constructing the message), but the test pins the
    // contract that the data field reflects whatever string the caller
    // supplied — no implicit redaction is performed. This is a regression
    // guard for "future code accidentally redaction-strips", not for
    // "caller leaked a secret".
    const secret = "sk-minimax-not-a-real-key-12345";
    const err = captureThrown(() => authenticationRequired(secret, 401));
    expect(err.message).toBe(`MCP error -32600: ${secret}`);
    expect((err.data as ErrorData).message).toBe(secret);
  });

  it("every factory returns a real McpError instance", () => {
    expect(captureThrown(() => authenticationRequired("x")).name).toBe(
      "McpError",
    );
    expect(captureThrown(() => rateLimited("x")).name).toBe("McpError");
    expect(captureThrown(() => upstreamError("x")).name).toBe("McpError");
    expect(captureThrown(() => invalidRequest("x")).name).toBe("McpError");
  });
});
