#!/usr/bin/env node
import { Readable, Writable } from "node:stream";
import { createRequire } from "node:module";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { AcpBridgeAgent } from "../src/agent.mjs";
import { ServeClient, TokenProvider } from "../src/serve-client.mjs";
import { booleanEnv, envValue, splitShellArgs } from "../src/env.mjs";

const require = createRequire(import.meta.url);
const { version } = require("../package.json");

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(
    [
      "axt-acp - unofficial Agent Client Protocol bridge",
      "",
      "Connects an ACP client to an external CLI over JSON-RPC and stdio.",
      "Use `acp` for Goose-compatible permissions.",
      "",
      "Environment:",
      "  BRIDGE_BACKEND_BIN    backend executable (default: axet-code on PATH)",
      "  BRIDGE_CWD            default workspace (default: current directory)",
      "  BRIDGE_PROJECT_ID     project ID (default: first available project)",
      "  BRIDGE_MODEL          default model as provider/model",
      "  BRIDGE_YOLO           approve tools automatically (default: 1; set 0 to ask)",
      "  BRIDGE_GOOSE_COMPAT=1 force Goose-compatible permission mode",
      "  BRIDGE_SERVE_ARGS     extra arguments for backend serve (quotes supported)",
      "  BRIDGE_TOKEN          fixed token for tests (avoid sharing it)",
      "  BRIDGE_DEBUG=1        log diagnostics to stderr",
      "",
    ].join("\n"),
  );
  process.exit(0);
}
if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

const env = { ...process.env };
if (args.includes("acp")) env.BRIDGE_GOOSE_COMPAT = "1";
const debug = booleanEnv(envValue(env, "BRIDGE_DEBUG", "AXET_ACP_DEBUG"), false);
const log = (...parts) => {
  if (debug) process.stderr.write(`[axt-acp] ${parts.join(" ")}\n`);
};
const bin = envValue(env, "BRIDGE_BACKEND_BIN", "AXET_CODE_BIN") || "axet-code";
const cwd = envValue(env, "BRIDGE_CWD", "AXET_ACP_CWD") || process.cwd();
const serveArgsText = envValue(env, "BRIDGE_SERVE_ARGS", "AXET_ACP_SERVE_ARGS");
let serveArgs = [];
try {
  serveArgs = serveArgsText ? splitShellArgs(serveArgsText) : [];
} catch (err) {
  process.stderr.write(`Invalid BRIDGE_SERVE_ARGS: ${err.message}\n`);
  process.exit(2);
}
const tokens = new TokenProvider({ bin, env, log });

const adapter = new AcpBridgeAgent({
  version,
  cwd,
  env,
  log,
  serveFactory: () => new ServeClient({ bin, cwd, env, tokens, log, args: serveArgs }),
});

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const connection = adapter.build().connect(stream);

const stop = async () => {
  await adapter.shutdown().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
connection.closed.then(stop);
