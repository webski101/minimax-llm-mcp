import { describe, expect, it } from "vitest";
import { encode } from "gpt-tokenizer/encoding/cl100k_base";
import {
  COUNT_TOKENS_ENCODING,
  DEFAULT_COUNT_TOKENS_MODEL,
  countTokens,
  type CountTokensMessage,
} from "../../src/tools/count-tokens.js";

// --- Known references ------------------------------------------------------
//
// The cl100k_base encoding is deterministic and stable. The expected
// counts below are pinned from running the encoder directly and were
// also cross-checked against the published tiktoken cl100k_base table.
// Any future change in the gpt-tokenizer library version (which ships
// its own data file) would shift these numbers and would be a
// deliberate, semver-major change.

const KNOWN_COUNTS: Array<{ input: string; tokens: number; ids: number[] }> = [
  { input: "", tokens: 0, ids: [] },
  { input: "Hello, world!", tokens: 4, ids: [9906, 11, 1917, 0] },
  {
    input: "The quick brown fox jumps over the lazy dog",
    tokens: 9,
    ids: [791, 4062, 14198, 39935, 35308, 927, 279, 16053, 5679],
  },
  { input: "Hello", tokens: 1, ids: [9906] },
  { input: "a", tokens: 1, ids: [64] },
  { input: "tokenization", tokens: 2, ids: [5963, 2065] },
  {
    input: "This is a test of the token counter.",
    tokens: 9,
    ids: [2028, 374, 264, 1296, 315, 279, 4037, 5663, 13],
  },
];

describe("countTokens — known-string determinism", () => {
  for (const { input, tokens, ids } of KNOWN_COUNTS) {
    it(`returns the deterministic count for ${JSON.stringify(input)}`, () => {
      const result = countTokens([{ role: "user", content: input }]);
      expect(result.total).toBe(tokens);
      // Cross-check: the per-message token count must match both
      // a direct `encode(...).length` call and the captured id list.
      expect(result.per_message).toHaveLength(1);
      expect(result.per_message[0]!.tokens).toBe(tokens);
      expect(encode(input)).toEqual(ids);
      expect(encode(input).length).toBe(tokens);
    });
  }
});

describe("countTokens — result shape", () => {
  it("returns model, encoding, total, and per_message", () => {
    const result = countTokens([{ role: "user", content: "hi" }]);
    expect(result.model).toBe(DEFAULT_COUNT_TOKENS_MODEL);
    expect(result.encoding).toBe(COUNT_TOKENS_ENCODING);
    expect(typeof result.total).toBe("number");
    expect(Array.isArray(result.per_message)).toBe(true);
  });

  it("reports the default MiniMax M3 model when no model is passed", () => {
    const result = countTokens([{ role: "user", content: "hi" }]);
    expect(result.model).toBe("MiniMax-M3");
  });

  it("honors an explicit `options.model` override", () => {
    const result = countTokens(
      [{ role: "user", content: "hi" }],
      { model: "MiniMax-M3-experimental" },
    );
    expect(result.model).toBe("MiniMax-M3-experimental");
    expect(result.encoding).toBe(COUNT_TOKENS_ENCODING);
  });

  it("always reports the cl100k_base encoding label", () => {
    const result = countTokens([{ role: "user", content: "anything" }]);
    expect(result.encoding).toBe("cl100k_base");
  });
});

describe("countTokens — per-message breakdown", () => {
  it("totals the per-message counts and preserves the input order", () => {
    const messages: CountTokensMessage[] = [
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "Hello, world!" },
      { role: "assistant", content: "Hi there!" },
    ];
    const result = countTokens(messages);
    expect(result.per_message).toHaveLength(3);
    // Roles are preserved in input order.
    expect(result.per_message.map((pm) => pm.role)).toEqual([
      "system",
      "user",
      "assistant",
    ]);
    // Total is the sum of the per-message counts (not the count of
    // the concatenated text — see the doc comment in count-tokens.ts).
    const sum = result.per_message.reduce((s, pm) => s + pm.tokens, 0);
    expect(result.total).toBe(sum);
    // "Hello, world!" is a known 4-token input.
    const userTokens = result.per_message[1]!.tokens;
    expect(userTokens).toBe(4);
    expect(result.total).toBeGreaterThanOrEqual(4);
  });

  it("returns an empty breakdown and total=0 for an empty message list", () => {
    const result = countTokens([]);
    expect(result.total).toBe(0);
    expect(result.per_message).toEqual([]);
    expect(result.model).toBe(DEFAULT_COUNT_TOKENS_MODEL);
    expect(result.encoding).toBe(COUNT_TOKENS_ENCODING);
  });

  it("counts an empty-string message as 0 tokens, not skipped", () => {
    const result = countTokens([{ role: "user", content: "" }]);
    expect(result.total).toBe(0);
    expect(result.per_message).toEqual([{ role: "user", tokens: 0 }]);
  });

  it("sums per-message counts when concatenating two known strings", () => {
    const r1 = countTokens([{ role: "user", content: "Hello, world!" }]);
    const r2 = countTokens([{ role: "user", content: "Hello" }]);
    const rCombined = countTokens([
      { role: "user", content: "Hello, world!" },
      { role: "user", content: "Hello" },
    ]);
    expect(rCombined.total).toBe(r1.total + r2.total);
    expect(rCombined.per_message.map((pm) => pm.tokens)).toEqual([
      r1.per_message[0]!.tokens,
      r2.per_message[0]!.tokens,
    ]);
  });
});

describe("countTokens — purity & determinism", () => {
  it("returns the same result on repeated calls (no hidden state)", () => {
    const messages: CountTokensMessage[] = [
      { role: "user", content: "deterministic test" },
    ];
    const a = countTokens(messages);
    const b = countTokens(messages);
    expect(a).toEqual(b);
  });

  it("does not mutate the input messages array", () => {
    const messages: CountTokensMessage[] = [
      { role: "user", content: "stable" },
    ];
    const snapshot = JSON.parse(JSON.stringify(messages));
    countTokens(messages);
    expect(messages).toEqual(snapshot);
  });
});
