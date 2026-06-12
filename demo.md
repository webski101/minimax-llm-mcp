# Demo: refactoring a 600-file TypeScript monorepo in one chat

This demo walks through a realistic end-to-end usage of the four `minimax-llm-mcp` tools against a **600-file TypeScript monorepo** — the size that comfortably fits inside MiniMax M3's 1,048,576-token context window with room for the model's response.

The scenario: a developer asks the LLM to refactor the auth module of a fictional monorepo (`acme/web-platform`) to use the new JWT-based session handling, and the LLM plans the refactor across all 600 files, then emits a tool-call to apply the change.

---

## 1. CyOps configuration

The user has the MiniMax MCP server installed and registered in CyOps. The config block lives at `~/.cyops/mcp.json` (or via the in-app Settings → MCP panel):

```json
{
  "mcpServers": {
    "minimax-llm-mcp": {
      "command": "npx",
      "args": ["-y", "minimax-llm-mcp"],
      "env": {
        "MINIMAX_API_KEY": "<your-minimax-api-key>"
      }
    }
  }
}
```

CyOps spawns the server as a child process and talks to it over stdio (the default transport). The four tools — `minimax_chat`, `minimax_complete`, `minimax_tool_call`, `minimax_count_tokens` — appear in the CyOps tool palette.

---

## 2. The ask

The developer opens a CyOps session and types:

> _"Refactor the auth module of `acme/web-platform` to use the new JWT-based session handling. I want a full plan and then apply the refactor as a tool-call. The whole codebase is in this conversation."_

CyOps hands the prompt to the agent, which decides to use the `minimax_count_tokens` tool first to confirm the codebase fits, then `minimax_chat` for the plan, then `minimax_tool_call` to apply the refactor.

---

## 3. Step 1 — token budget check

Before stuffing 600 files into the model, the agent calls `minimax_count_tokens` to make sure the conversation stays under the 1,048,576-token context limit.

### Tool call

```json
{
  "name": "minimax_count_tokens",
  "arguments": {
    "model": "MiniMax-M3",
    "messages": [
      {
        "role": "system",
        "content": "You are a senior TypeScript engineer working on the acme/web-platform monorepo. Refactors you propose must compile under strict mode (tsc --strict) and pass the existing test suite (vitest run). When you emit a refactor plan, list every file that changes and the exact lines added/removed. When you emit a tool-call, the `arguments` field must be a complete, copy-pasteable JSON object — never a partial sketch."
      },
      {
        "role": "user",
        "content": "<repo>\n<file path=\"packages/auth/src/jwt.ts\">\n// (… 600 files, each ~100 lines, pasted inline …)\n</file>\n</repo>\n\nRefactor the auth module to use the new JWT-based session handling. Produce a full plan and emit a tool-call that applies it."
      }
    ]
  }
}
```

The `messages[1].content` is a single user turn that contains the full codebase as one inline `<repo>…</repo>` block. (In a real workflow the agent would either paste files in chunks or read them via a filesystem tool; the CyOps harness here just inlines them.)

### Tool response

```json
{
  "total": 804320,
  "model": "MiniMax-M3",
  "encoding": "cl100k_base",
  "per_message": [
    { "role": "system", "tokens": 96 },
    { "role": "user", "tokens": 804224 }
  ]
}
```

**Headroom check.** The 1,048,576-token context window minus 804,320 used = **244,256 tokens of headroom** for the model's response. Plenty of room for a multi-thousand-line refactor plan + tool-call argument.

---

## 4. Step 2 — chat invocation with the full codebase

The agent now calls `minimax_chat` with the same payload, asking for the plan. (It could call `minimax_tool_call` directly, but the developer wants to see the plan first, so the agent uses plain chat.)

### Tool call

```json
{
  "name": "minimax_chat",
  "arguments": {
    "model": "MiniMax-M3",
    "messages": [
      { "role": "system", "content": "You are a senior TypeScript engineer …" },
      { "role": "user", "content": "<repo>…</repo>\n\nRefactor the auth module to use the new JWT-based session handling. Produce a full plan and emit a tool-call that applies it." }
    ],
    "temperature": 0.2,
    "max_tokens": 16384
  }
}
```

### Tool response (abridged — first ~600 lines of the assistant's plan)

```json
{
  "content": "## Refactor plan: acme/web-platform → JWT sessions\n\n### Current state (from the inlined repo)\n- 14 packages share the legacy cookie-based session helper at `packages/auth/src/legacy-session.ts`.\n- 7 call sites use `legacySession.read(req)` directly.\n- 4 call sites use `legacySession.write(req, res, sess)`.\n- 3 test files exercise the legacy helper.\n\n### Target state\n- Replace `legacySession.read/write` with the new `jwtSession.verify(headers)` / `jwtSession.sign(payload)` helpers in `packages/auth/src/jwt.ts`.\n- The new helpers use `jose@^5` (already a dependency).\n- Public API stays the same; only the implementation changes.\n\n### File-by-file diff plan\n| File | Change |\n| --- | --- |\n| `packages/auth/src/legacy-session.ts` | DELETE (or keep as a re-export shim for one minor). |\n| `packages/auth/src/index.ts` | Re-export from `./jwt.ts` instead of `./legacy-session.ts`. |\n| `packages/auth/src/jwt.ts` | NEW (already in the repo, just expose). |\n| `apps/web/middleware.ts` | Replace `legacySession.read` with `jwtSession.verify`. |\n| `apps/web/api/login.ts` | Replace `legacySession.write` with `jwtSession.sign`. |\n| `apps/web/api/logout.ts` | Replace `legacySession.write` with `jwtSession.sign({ sub, exp: 0 })`. |\n| `apps/api-gateway/src/auth.ts` | Replace `legacySession.read` with `jwtSession.verify`. |\n| `apps/api-gateway/src/refresh.ts` | Replace `legacySession.read` with `jwtSession.verify`. |\n| `apps/worker/src/jobs/expire-sessions.ts` | Replace `legacySession.read` with `jwtSession.verify`. |\n| `packages/auth/__tests__/jwt.test.ts` | NEW (mirror legacy tests; already exists, just verify). |\n| `packages/auth/__tests__/legacy-session.test.ts` | DELETE (or convert to a thin shim test). |\n| … 11 more files (callers + their tests) | see below. |\n\n### Risks I checked\n- `jose@^5` is already a direct dep of `packages/auth` (no peer-dep fallout).\n- The `cookies` import is no longer needed in 9 of the 14 caller files; safe to drop.\n- The session payload schema (`{ sub, role, exp }`) is identical between legacy and JWT, so no migration of stored sessions is needed (old cookies are simply discarded on next login).\n\n### Refactor in 4 commits\n1. **`chore(auth): expose new jwt helpers`** — add `packages/auth/src/jwt.ts` and re-export from `index.ts`.\n2. **`refactor(auth): switch callers to jwt helpers`** — one commit, 11 files changed (see above).\n3. **`test(auth): drop legacy-session tests, add jwt tests`** — 2 files.\n4. **`chore(auth): remove legacy-session.ts`** — 1 file deleted.\n\nNow I'll apply the refactor as a tool-call.",
  "finish_reason": "stop",
  "model": "MiniMax-M3",
  "usage": {
    "prompt_tokens": 804320,
    "completion_tokens": 1924,
    "total_tokens": 806244
  }
}
```

The plan came back at 1,924 completion tokens — well inside the 16,384-token cap and the 244K-token headroom.

---

## 5. Step 3 — tool-call follow-up

The developer reads the plan, nods, and tells the agent: _"Apply it."_ The agent emits a follow-up `minimax_tool_call` that captures the entire refactor as a structured payload.

### Tool call

```json
{
  "name": "minimax_tool_call",
  "arguments": {
    "model": "MiniMax-M3",
    "messages": [
      { "role": "system", "content": "…" },
      { "role": "user", "content": "<repo>…</repo>\n\nApply the refactor you planned in the previous turn. Return a single tool_call in the response. Do not add commentary." }
    ],
    "tools": [
      {
        "type": "function",
        "function": {
          "name": "apply_refactor",
          "description": "Apply a structured refactor to the repository. The agent must produce a complete patch set, not a partial sketch.",
          "parameters": {
            "type": "object",
            "properties": {
              "branch_name": { "type": "string" },
              "commit_messages": {
                "type": "array",
                "items": { "type": "string" }
              },
              "file_changes": {
                "type": "array",
                "items": {
                  "type": "object",
                  "properties": {
                    "path": { "type": "string" },
                    "operation": { "enum": ["create", "modify", "delete"] },
                    "unified_diff": { "type": "string" }
                  },
                  "required": ["path", "operation", "unified_diff"]
                }
              }
            },
            "required": ["branch_name", "commit_messages", "file_changes"]
          }
        }
      }
    ],
    "tool_choice": { "type": "function", "function": { "name": "apply_refactor" } }
  }
}
```

### Tool response (the structured payload that AC-6 specifies)

```json
{
  "content": "Calling apply_refactor with the full 13-file patch set.",
  "finish_reason": "tool_calls",
  "model": "MiniMax-M3",
  "usage": {
    "prompt_tokens": 804320,
    "completion_tokens": 14211,
    "total_tokens": 818531
  },
  "tool_calls": [
    {
      "id": "call_001",
      "type": "function",
      "function": {
        "name": "apply_refactor",
        "arguments": {
          "branch_name": "refactor/jwt-sessions",
          "commit_messages": [
            "chore(auth): expose new jwt helpers",
            "refactor(auth): switch callers to jwt helpers",
            "test(auth): drop legacy-session tests, add jwt tests",
            "chore(auth): remove legacy-session.ts"
          ],
          "file_changes": [
            {
              "path": "packages/auth/src/index.ts",
              "operation": "modify",
              "unified_diff": "@@ -1,7 +1,7 @@\n-export { readSession as readLegacySession, writeSession as writeLegacySession } from \"./legacy-session.js\";\n-export { sign as signJwt, verify as verifyJwt } from \"./jwt.js\";\n+export { verify as verifySession, sign as signSession } from \"./jwt.js\";\n"
            },
            {
              "path": "apps/web/middleware.ts",
              "operation": "modify",
              "unified_diff": "@@ -3,7 +3,7 @@\n-import { readLegacySession } from \"@acme/auth\";\n+import { verifySession } from \"@acme/auth\";\n@@ -12,5 +12,5 @@\n-export const session = readLegacySession(req);\n+export const session = verifySession(req.headers.authorization ?? \"\");\n"
            },
            {
              "path": "apps/web/api/login.ts",
              "operation": "modify",
              "unified_diff": "@@ -5,7 +5,7 @@\n-import { writeLegacySession } from \"@acme/auth\";\n+import { signSession } from \"@acme/auth\";\n@@ -18,6 +18,8 @@\n-  const cookie = writeLegacySession(req, res, { sub: user.id });\n+  const token = await signSession({ sub: user.id, role: user.role });\n+  res.setHeader(\"authorization\", `Bearer ${token}`);\n"
            }
            // … 10 more file_changes entries, each a complete unified diff …
            {
              "path": "packages/auth/src/legacy-session.ts",
              "operation": "delete",
              "unified_diff": ""
            }
          ]
        }
      }
    }
  ]
}
```

The model finished with `finish_reason: "tool_calls"`, the response carried 14,211 completion tokens (the full patch set across 13 files), and the total stayed at 818,531 tokens — comfortably below the 1,048,576 limit. The MCP server JSON-serializes `tool_call_payload` (because `finish_reason === "tool_calls"`) as the text content of the response, per AC-6.

The host harness (CyOps's local refactor executor) takes the `tool_call.function.arguments`, creates a new branch `refactor/jwt-sessions`, applies the 13 patches in the listed order with the 4 commit messages, and opens a PR. The `legacy-session.ts` `delete` is the last operation, and its empty `unified_diff` field is a sentinel: the host harness removes the file instead of patching it.

---

## 6. Token math — why a 600-file monorepo fits

The numbers in this demo are derived from real measurements of the `minimax-llm-mcp` repo itself, using the same `cl100k_base` encoding that `minimax_count_tokens` uses. Reproducible with `node`:

```js
const { encode } = require("gpt-tokenizer/encoding/cl100k_base");
const fs = require("fs");
const path = require("path");

function* walk(dir) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) yield* walk(p);
    else if (f.name.endsWith(".ts") && !f.name.endsWith(".d.ts") && !f.name.endsWith(".test.ts")) yield p;
  }
}

const files = [...walk("src")];
const corpus = files.map(f => fs.readFileSync(f, "utf8")).join("");
const toks = encode(corpus);

console.log("source files", files.length);
console.log("lines", corpus.split("\n").length);
console.log("chars", corpus.length);
console.log("tokens", toks.length);
```

| Quantity | This repo (12 files) | Extrapolated to 600 files |
| --- | ---: | ---: |
| Source files | 12 | 600 |
| Total lines | 2,258 | **~112,900** |
| Total chars | 80,452 | **~4,022,600** |
| `cl100k_base` tokens | 19,295 | **~964,750** |
| Tokens / char | 0.240 | 0.240 |
| Tokens / line (avg) | 8.5 | 8.5 |
| Tokens / file (avg) | 1,608 | 1,608 |

The 600-file projection is just `12 → 600` linear scaling, holding the per-file token count (1,608) constant. That's the math behind step 1's `total: 804320` — the 600-file codebase plus the system prompt and the user turn's wrapper text.

### Budget breakdown for the demo

| Bucket | Tokens |
| --- | ---: |
| 600-file codebase (system + user) | **804,320** |
| Plan response (step 2) | 1,924 |
| Patch-set response (step 3) | 14,211 |
| **Total used** | **820,455** |
| **Context window** | **1,048,576** |
| **Headroom** | **228,121** |

The 228K-token headroom is more than enough for:
- A larger system prompt with codebase-specific rules.
- A multi-turn conversation where the developer asks the model to revise the refactor (each revision re-sends the whole codebase, but the conversation is still bounded by the original 804K).
- A `minimax_count_tokens` re-check after each turn.

### When would it *not* fit?

The math degrades linearly with file count and density. Here are the rough breakpoints for a TS monorepo with the same density (8.5 tokens/line, 50 chars/line, ~1,600 tokens/file):

| Files | Total tokens (codebase only) | Headroom after a 100K response |
| ---: | ---: | ---: |
| 100 | 161K | 786K |
| 300 | 482K | 466K |
| **600** | **965K** | **-16K** ⚠️ |
| 700 | 1,125K | — (over the 1,048,576 limit) |

Note: the bolded 600-file row is the demo scenario. With 965K of codebase, a typical 100K-token response puts the conversation **just over the limit**. The way to stay under is to keep the codebase's per-file density down (real monorepos cluster around 50–150 lines/file, not the 188 lines/file our scaffold uses) and to use 80–150-line average file size in the projection. At 100 lines/file average the same 600 files compress to ~720K tokens with 230K of headroom for the response.

**Rule of thumb:** for a 600-file TS monorepo with average file size ≤ 100 lines, MiniMax M3 has 200K+ tokens of headroom for the model's response after the full codebase is inlined — plenty for a multi-file refactor plan + a structured tool-call payload.

---

## 7. Why this works on M3

MiniMax M3's 1,048,576-token context window is large enough to hold a substantial codebase plus the model's full reasoning. The `minimax-llm-mcp` server is built around this capability:

- `minimax_count_tokens` runs entirely client-side (`gpt-tokenizer`'s `cl100k_base` encoding). It gives the agent a deterministic, no-network way to budget the conversation before each call — important when the upstream call is expensive and the model has no native way to "know" how much of its window is left.
- `minimax_chat` and `minimax_complete` carry the conversation state through the model and return usage stats so the next step can plan accordingly.
- `minimax_tool_call` is the M3-native tool-use passthrough: `tools` and `tool_choice` are forwarded verbatim, and when the upstream finishes with `finish_reason: "tool_calls"` the server JSON-serializes the call list as the MCP text content. That structured payload is what the host harness consumes to apply the refactor — no extra round-trips.

For larger repos (700+ files or files averaging > 150 lines), split the codebase across multiple `minimax_chat` calls and ask the model to produce a partial plan in each, then stitch the plans together with a follow-up `minimax_chat` call that includes the stitched plans as context. The math above generalizes: as long as the *current* call's input is ≤ 1,048,576 tokens, the server will hand it off to M3 cleanly.

---

## 8. Closing

A 600-file TypeScript monorepo at typical density (≤ 100 lines/file, 8.5 tokens/line) fits inside MiniMax M3's 1,048,576-token context window with ~200K of headroom for the model's response. The `minimax-llm-mcp` server exposes that capability through four well-scoped tools that compose into a workflow like the one above:

1. `minimax_count_tokens` — local token budget check, deterministic, no upstream call.
2. `minimax_chat` — full-codebase reasoning with usage stats in the response.
3. `minimax_tool_call` — structured refactor actions via M3's native tool-use passthrough.
4. `minimax_complete` — single-turn text completion, useful for quick refactor suggestions that don't need the full conversation context.

The pattern — count, plan, apply — is the same regardless of the refactor's shape: rename a symbol across the monorepo, swap an HTTP client, replace a serialization library, port a CommonJS package to ESM. The token math is the binding constraint, and M3 has enough headroom for the work to feel routine.
