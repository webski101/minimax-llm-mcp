import { describe, expect, it } from "vitest";
import {
  CONFIG_SCHEMA,
  ConfigError,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_TRANSPORT,
  loadConfig,
  type Config,
} from "../src/config.js";

// Hermetic env builders. Nothing here reads `process.env`; all env objects
// are constructed in-test and frozen to catch accidental mutations.
function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string> = {
    MINIMAX_API_KEY: "test-key-do-not-log",
  };
  const merged = { ...base, ...overrides };
  return Object.freeze(merged);
}

describe("loadConfig", () => {
  it("returns defaults when only MINIMAX_API_KEY is set", () => {
    const cfg = loadConfig(env());
    expect(cfg).toEqual({
      MINIMAX_API_KEY: "test-key-do-not-log",
      TRANSPORT: DEFAULT_TRANSPORT,
      REQUEST_TIMEOUT_MS: DEFAULT_REQUEST_TIMEOUT_MS,
      RETRY_ON_429: true,
      MINIMAX_EMBEDDING_ENABLED: false,
    });
  });

  it("parses TRANSPORT=sse", () => {
    const cfg = loadConfig(env({ TRANSPORT: "sse" }));
    expect(cfg.TRANSPORT).toBe("sse");
  });

  it("parses REQUEST_TIMEOUT_MS as a number", () => {
    const cfg = loadConfig(env({ REQUEST_TIMEOUT_MS: "1234" }));
    expect(cfg.REQUEST_TIMEOUT_MS).toBe(1234);
    expect(typeof cfg.REQUEST_TIMEOUT_MS).toBe("number");
  });

  it("parses RETRY_ON_429=false", () => {
    const cfg = loadConfig(env({ RETRY_ON_429: "false" }));
    expect(cfg.RETRY_ON_429).toBe(false);
  });

  it("parses MINIMAX_EMBEDDING_ENABLED=true", () => {
    const cfg = loadConfig(env({ MINIMAX_EMBEDDING_ENABLED: "true" }));
    expect(cfg.MINIMAX_EMBEDDING_ENABLED).toBe(true);
  });

  it("accepts mixed-case boolean strings", () => {
    expect(loadConfig(env({ RETRY_ON_429: "TRUE" })).RETRY_ON_429).toBe(true);
    expect(loadConfig(env({ RETRY_ON_429: "False" })).RETRY_ON_429).toBe(false);
    expect(
      loadConfig(env({ MINIMAX_EMBEDDING_ENABLED: "TRUE" }))
        .MINIMAX_EMBEDDING_ENABLED,
    ).toBe(true);
  });

  it("throws ConfigError on missing MINIMAX_API_KEY", () => {
    expect(() => loadConfig(Object.freeze({}))).toThrow(ConfigError);
    expect(() => loadConfig(Object.freeze({}))).toThrow(/MINIMAX_API_KEY/);
  });

  it("throws ConfigError on empty MINIMAX_API_KEY", () => {
    expect(() => loadConfig(env({ MINIMAX_API_KEY: "" }))).toThrow(ConfigError);
    expect(() => loadConfig(env({ MINIMAX_API_KEY: "" }))).toThrow(
      /MINIMAX_API_KEY/,
    );
  });

  it("throws ConfigError on invalid TRANSPORT", () => {
    expect(() => loadConfig(env({ TRANSPORT: "http" }))).toThrow(ConfigError);
    expect(() => loadConfig(env({ TRANSPORT: "http" }))).toThrow(/TRANSPORT/);
  });

  it("throws ConfigError on non-numeric REQUEST_TIMEOUT_MS", () => {
    expect(() =>
      loadConfig(env({ REQUEST_TIMEOUT_MS: "not-a-number" })),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig(env({ REQUEST_TIMEOUT_MS: "not-a-number" })),
    ).toThrow(/REQUEST_TIMEOUT_MS/);
  });

  it("throws ConfigError on REQUEST_TIMEOUT_MS <= 0", () => {
    expect(() => loadConfig(env({ REQUEST_TIMEOUT_MS: "0" }))).toThrow(
      ConfigError,
    );
    expect(() => loadConfig(env({ REQUEST_TIMEOUT_MS: "-1" }))).toThrow(
      ConfigError,
    );
  });

  it("throws ConfigError on non-boolean RETRY_ON_429", () => {
    expect(() => loadConfig(env({ RETRY_ON_429: "yes" }))).toThrow(ConfigError);
    expect(() => loadConfig(env({ RETRY_ON_429: "1" }))).toThrow(ConfigError);
  });

  it("does not mutate the supplied env object", () => {
    const original = env();
    const snapshot = { ...original };
    loadConfig(original);
    expect(original).toEqual(snapshot);
  });
});

describe("CONFIG_SCHEMA", () => {
  it("is importable and parses a valid env", () => {
    const parsed: Config = CONFIG_SCHEMA.parse(env());
    expect(parsed.MINIMAX_API_KEY).toBe("test-key-do-not-log");
  });
});
