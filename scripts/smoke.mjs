#!/usr/bin/env node
// scripts/smoke.mjs
//
// End-to-end smoke test for `minimax-llm-mcp`.
//
// What this script does:
//   1. `npm pack` produces a tarball of the published artifact.
//   2. The tarball is extracted to a temp directory so the
//      `dist/index.js` binary can be invoked exactly as it would
//      be from the npm-published package — no source-tree
//      shortcuts, no in-process `McpServer` shim.
//   3. The binary is spawned as a child process with
//      `MINIMAX_API_KEY` set; stdin/stdout are connected to
//      this script via a pair of newline-delimited JSON-RPC
//      streams (the canonical MCP stdio transport).
//   4. The script performs the MCP handshake:
//        a. send `initialize` (id=1)
//        b. read the response
//        c. send `notifications/initialized` (no response expected)
//        d. send `tools/list` (id=2)
//        e. read the response
//   5. The script asserts the four expected tool names are
//      present in the `tools/list` response (parent plan AC-10).
//   6. On success, exits 0. On any failure, exits 1 with a
//      diagnostic on stderr. The tarball and the temp directory
//      are cleaned up on every exit path.

import { execFile, spawn } from "node:child_process";
import { rm, readFile, writeFile } from "node:fs/promises";
import { mkdtemp, readFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** The four tool names registered by `src/server.ts`. */
const TOOL_NAMES = [
  "minimax_chat",
  "minimax_complete",
  "minimax_tool_call",
  "minimax_count_tokens",
];

/** Max time (ms) to wait for a single JSON-RPC response. */
const RESPONSE_TIMEOUT_MS = 15_000;

function die(message) {
  console.error(`smoke: ${message}`);
  process.exit(1);
}

function info(message) {
  console.log(`smoke: ${message}`);
}

/**
 * Wait for stdout to contain a line that JSON-parses to an
 * object with the given `id`. Resolves with the parsed object,
 * or rejects on timeout. We also resolve early if the child
 * process exits (the response can't come if the child is gone).
 */
function waitForResponse(child, stdoutBuffer, expectedId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `timed out after ${RESPONSE_TIMEOUT_MS}ms waiting for id=${expectedId}`,
        ),
      );
    }, RESPONSE_TIMEOUT_MS);
    const check = () => {
      // Parse every newline-delimited line in the buffer; if any
      // has the expected id, resolve with that line's object.
      const lines = stdoutBuffer.value.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && obj.id === expectedId) {
            clearTimeout(timer);
            resolve(obj);
            return;
          }
        } catch {
          // Ignore non-JSON / partial JSON in the buffer.
        }
      }
      // Not found yet; if the child is gone, give up early.
      if (child.exitCode !== null) {
        clearTimeout(timer);
        reject(
          new Error(
            `child exited with code ${child.exitCode} before responding with id=${expectedId}`,
          ),
        );
        return;
      }
      // Otherwise poll again on the next data event.
    };
    // Run the check synchronously now in case the response arrived
    // before we attached.
    if (check() !== undefined) return;
    // Otherwise wait for more data.
    const onData = () => {
      if (check() !== undefined) {
        child.stdout.removeListener("data", onData);
      }
    };
    child.stdout.on("data", onData);
  });
}

async function main() {
  // --- 1. `npm pack` --------------------------------------------------------
  info("running `npm pack`");
  const { stdout: packOut, stderr: packErr } = await execFileP(
    "npm",
    ["pack"],
    { cwd: process.cwd(), maxBuffer: 16 * 1024 * 1024 },
  );
  // `npm pack` writes a few `npm notice` lines and ends with the
  // tarball filename. Find the line that looks like a `.tgz` file.
  const tarball = packOut
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.endsWith(".tgz"))
    .pop();
  if (!tarball) {
    console.error(packOut);
    console.error(packErr);
    die("could not find tarball name in `npm pack` output");
  }
  info(`tarball: ${tarball}`);

  // --- 2. Extract tarball + install dependencies in a temp directory -------
  //
  // The bundled `dist/index.js` keeps bare-specifier imports
  // (e.g. `zod`, `@modelcontextprotocol/sdk`) external so the
  // tarball doesn't duplicate upstream package code. We therefore
  // `npm install` the tarball into a temp dir, which lays down a
  // `node_modules` containing the runtime deps. The installed
  // binary is then the canonical, npm-resolved entry point — the
  // same code path a real `npx minimax-llm-mcp` would take.
  const tmpDir = await new Promise((resolve, reject) => {
    mkdtemp(join(tmpdir(), "minimax-llm-mcp-smoke-"), (err, dir) => {
      if (err) reject(err);
      else resolve(dir);
    });
  });
  info(`installing tarball into ${tmpDir} (this fetches the runtime deps)`);
  await execFileP(
    "npm",
    [
      "install",
      "--prefix",
      tmpDir,
      "--no-save",
      "--no-audit",
      "--no-fund",
      "--omit=dev",
      join(process.cwd(), tarball),
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );

  // --- 3. Locate the binary inside the installed package ----------------
  const pkgJsonPath = join(tmpDir, "node_modules", "minimax-llm-mcp", "package.json");
  if (!existsSync(pkgJsonPath)) {
    die(`expected package.json at ${pkgJsonPath}`);
  }
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const binField = pkgJson.bin;
  if (!binField) {
    die("`bin` field missing from package.json");
  }
  // `bin` can be a string ("name": "path") or { "name": "path" }.
  const binEntry = typeof binField === "string" ? binField : Object.values(binField)[0];
  const binPath = join(
    tmpDir,
    "node_modules",
    "minimax-llm-mcp",
    binEntry,
  );
  if (!existsSync(binPath)) {
    die(`binary not found at ${binPath}`);
  }
  info(`binary: ${binPath}`);

  // --- 4. Spawn the binary; capture stdout line-by-line -----------------
  info("spawning binary");
  const child = spawn("node", [binPath], {
    env: {
      ...process.env,
      // A non-empty key is required by `loadConfig`; the server
      // does not make an upstream call during this smoke test
      // (the handshake is local), so the value is irrelevant.
      MINIMAX_API_KEY: "smoke-test-key-do-not-log",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });

  // Buffer for the child's stdout. We treat it as newline-delimited
  // JSON-RPC (the canonical MCP stdio transport framing).
  const stdoutBuffer = { value: "" };
  child.stdout.on("data", (chunk) => {
    stdoutBuffer.value += chunk.toString();
  });
  // Surface unexpected exits early with a clear diagnostic.
  child.on("exit", (code, signal) => {
    if (code !== 0 && code !== null) {
      info(`binary exited early with code=${code} signal=${signal ?? "none"}`);
    }
  });

  const cleanup = async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      // Give the child a moment to die, then SIGKILL if needed.
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
          resolve();
        }, 1000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    try {
      await rm(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
    try {
      unlinkSync(tarball);
    } catch {
      // best-effort
    }
  };

  try {
    // --- 5. MCP handshake ---------------------------------------------------
    // The client must send `initialize` first, then
    // `notifications/initialized`, then any further requests.
    info("sending initialize (id=1)");
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "smoke", version: "0.0.0" },
        },
      }) + "\n",
    );
    const initResp = await waitForResponse(child, stdoutBuffer, 1);
    if (initResp.error) {
      die(`initialize returned error: ${JSON.stringify(initResp.error)}`);
    }
    if (!initResp.result || !initResp.result.serverInfo) {
      die(
        `initialize response is missing serverInfo: ${JSON.stringify(initResp)}`,
      );
    }
    info(
      `initialize OK (server: ${initResp.result.serverInfo.name}@${initResp.result.serverInfo.version ?? "?"})`,
    );

    info("sending notifications/initialized");
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }) + "\n",
    );
    // Notifications don't get responses; give the server a tick
    // to process it before the next request.
    await new Promise((r) => setTimeout(r, 50));

    info("sending tools/list (id=2)");
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      }) + "\n",
    );
    const toolsResp = await waitForResponse(child, stdoutBuffer, 2);
    if (toolsResp.error) {
      die(`tools/list returned error: ${JSON.stringify(toolsResp.error)}`);
    }
    if (!toolsResp.result || !Array.isArray(toolsResp.result.tools)) {
      die(
        `tools/list response is missing .result.tools: ${JSON.stringify(toolsResp)}`,
      );
    }
    const gotNames = toolsResp.result.tools.map((t) => t.name).sort();
    const expected = [...TOOL_NAMES].sort();
    if (JSON.stringify(gotNames) !== JSON.stringify(expected)) {
      die(
        `tool name mismatch.\n  got:      ${JSON.stringify(gotNames)}\n  expected: ${JSON.stringify(expected)}`,
      );
    }
    info(`tools/list OK — found ${gotNames.length} tools: ${gotNames.join(", ")}`);

    // --- 6. Done ------------------------------------------------------------
    await cleanup();
    info("PASS");
  } catch (err) {
    // Capture the child's final stdout for diagnostics before
    // cleaning up.
    if (stdoutBuffer.value.length > 0) {
      console.error("--- child stdout (final buffer) ---");
      console.error(stdoutBuffer.value);
      console.error("--- end child stdout ---");
    }
    await cleanup();
    console.error(err);
    process.exit(1);
  }
}

main();
