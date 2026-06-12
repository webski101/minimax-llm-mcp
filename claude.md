# `minimax-llm-mcp` — Claude Agent Standards

This file documents the conventions Claude must follow when working on the `minimax-llm-mcp` TypeScript MCP server. It exists so that every session has a single source of truth for build commands, source layout, and behavioral expectations.

## Project Summary
- **Package name:** `minimax-llm-mcp`
- **Purpose:** Model Context Protocol (MCP) server that exposes the MiniMax M3 LLM API to MCP-compatible clients over `stdio` and SSE/HTTP transports.
- **Output format:** CommonJS (CJS), bundled with `tsup`, targeting Node.js 18+.
- **License:** MIT.

## Toolchain
- Node.js `>=18` (locally tested with Node 24.15.0).
- Package manager: `npm` (lockfile is `package-lock.json`).
- Bundler: `tsup` (configured via `tsup.config.ts`).
- Type checker: `tsc --noEmit` (configured via `tsconfig.json`).
- Test runner: `vitest` (configured via `vitest.config.ts`).

## Source Layout
- `src/index.ts` — public entry; re-exports the configured MCP server and helpers.
- `src/server.ts` — `McpServer` construction and tool registration.
- `src/config.ts` — typed configuration loader (reads `process.env`).
- `src/client.ts` — MiniMax M3 HTTP client.
- `src/errors.ts` — shared error types and serialization helpers.
- `src/transports/` — `stdio` and `sse` transport adapters.
- `src/tools/` — individual MCP tool implementations.
- `tests/` — `vitest` unit and integration tests (mirrors `src/`).
- `docs/` — human-authored design notes and planning artifacts.
- `scripts/` — local helper scripts (sandboxed, not shipped).

## Build & Verification Commands
Always run from the workspace root.
- `npm install` — install dependencies.
- `npm run build` — bundle CJS output into `dist/`.
- `npm run dev` — `tsup --watch` for local iteration.
- `npm run typecheck` — `tsc --noEmit` strict check.
- `npm test` — `vitest run`.
- `npm run coverage` — `vitest run --coverage`.

## Environment Variables
The package reads the following env vars; all are documented in `.env.example`:
- `MINIMAX_API_KEY` — MiniMax M3 API key (required at runtime).
- `TRANSPORT` — `stdio` (default) or `sse`.
- `REQUEST_TIMEOUT_MS` — per-request timeout in ms (default `300000`).
- `RETRY_ON_429` — whether to retry on `429` rate-limit responses (default `true`).
- `MINIMAX_EMBEDDING_ENABLED` — enable the experimental embedding tool (default `false`).

## Coding Conventions
- TypeScript `strict: true`; no `any` in committed code.
- ES2022 syntax, `NodeNext` module resolution, CJS output.
- Public exports are typed; consumers see `.d.ts` from `dist/`.
- Errors thrown from the MCP layer are wrapped in the package's typed error classes from `src/errors.ts`; never leak raw HTTP status text.
- No secrets in source; secrets are read from `process.env` only.

## Git Conventions
- One acceptance criterion per commit, with messages of the form:
  `harness(iter-NN): <concise description of the slice>`.
- Do not commit `node_modules/`, `dist/`, `coverage/`, `.env`, or harness metadata (`.humanize/`, `.rlcr/`, `.research/`, `.claude/`).
- Avoid rewriting history of previously committed AC slices.

## Out of Scope (for this scaffold step)
- Implementing MCP tools (chat, complete, tool-call, count-tokens, embed).
- Adding runtime deps beyond what `tsup`/`tsc`/`vitest` need.
- Authoring `prepublishOnly` or publishing flows.
- Configuring CI, lint, or pre-commit hooks.
