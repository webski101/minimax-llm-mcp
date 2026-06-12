// Environment configuration for minimax-llm-mcp.
//
// `loadConfig` is a pure function: it does not call `dotenv.config()` itself,
// and it does not read `process.env` unless the caller passes it in. The
// eventual server entry point (`src/index.ts`, when it is filled out) is
// expected to call `dotenv.config()` first and then `loadConfig(process.env)`.
// Keeping the loader pure means tests can pass in a frozen env object and
// stay hermetic — they never touch the network or the host environment.

import { z } from "zod";

/**
 * Thrown by `loadConfig` when the supplied env fails validation, or when
 * the required `MINIMAX_API_KEY` is missing or empty. The `message` is
 * intended to be safe to log to stderr (no secret material is included).
 */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
  constructor(message: string) {
    super(message);
  }
}

/**
 * Coerces a `true`/`false` env string (case-insensitive) into a boolean.
 * Anything else is a validation error at parse time, so the function
 * itself can be total over its input domain once the schema accepts it.
 */
const booleanFromString = z
  .union([z.literal("true"), z.literal("false"), z.literal("TRUE"), z.literal("FALSE"), z.literal("True"), z.literal("False")])
  .transform((v) => v.toLowerCase() === "true");

/**
 * Zod schema for the runtime config. Mirrors the variables documented in
 * `.env.example`. `MINIMAX_API_KEY` is required; everything else has a
 * documented default.
 */
export const CONFIG_SCHEMA = z.object({
  MINIMAX_API_KEY: z
    .string()
    .min(1, "MINIMAX_API_KEY must not be empty"),
  TRANSPORT: z.enum(["stdio", "sse"]).default("stdio"),
  REQUEST_TIMEOUT_MS: z.coerce
    .number()
    .int("REQUEST_TIMEOUT_MS must be an integer")
    .positive("REQUEST_TIMEOUT_MS must be > 0")
    .default(300000),
  RETRY_ON_429: booleanFromString.default(true),
  MINIMAX_EMBEDDING_ENABLED: booleanFromString.default(false),
});

/**
 * Runtime configuration consumed by the rest of the server. The shape
 * matches `CONFIG_SCHEMA` exactly; the env-var-style keys are preserved
 * verbatim so call sites can read straight from `process.env`-style names.
 */
export type Config = z.infer<typeof CONFIG_SCHEMA>;

/**
 * Default request timeout in milliseconds. Exported so callers (and tests)
 * can reference the same constant without re-deriving it.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 300000;

/**
 * Default transport. Exported for the same reason.
 */
export const DEFAULT_TRANSPORT: Config["TRANSPORT"] = "stdio";

/**
 * Validate the given env object and return a typed `Config`. Throws
 * `ConfigError` (with a human-readable message identifying the failing
 * field) when validation fails. The supplied `env` is not mutated.
 *
 * The loader does not call `dotenv.config()`; the caller is responsible
 * for loading `.env` before invoking it. This keeps `loadConfig` testable
 * in isolation.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = CONFIG_SCHEMA.safeParse(env);
  if (!result.success) {
    const issue = result.error.issues[0];
    if (!issue) {
      throw new ConfigError("Invalid configuration");
    }
    const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
    throw new ConfigError(`Invalid configuration at ${path}: ${issue.message}`);
  }
  return result.data;
}
