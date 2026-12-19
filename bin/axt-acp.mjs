#!/usr/bin/env node
import { Readable, Writable } from "node:stream";
import { createRequire } from "node:module";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { AxetAcpAgent } from "../src/agent.mjs";
import { ServeClient, TokenProvider } from "../src/serve-client.mjs";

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
      "  BRIDGE_SERVE_ARGS     extra space-separated arguments for backend serve",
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
for (const [current, legacy] of Object.entries({
  BRIDGE_BACKEND_BIN: "AXET_CODE_BIN",
  BRIDGE_CWD: "AXET_ACP_CWD",
  BRIDGE_PROJECT_ID: "AXET_ACP_PROJECT_ID",
  BRIDGE_MODEL: "AXET_ACP_MODEL",
  BRIDGE_YOLO: "AXET_ACP_YOLO",
  BRIDGE_TOKEN: "AXET_ACP_TOKEN",
  BRIDGE_DEBUG: "AXET_ACP_DEBUG",
  BRIDGE_SERVE_ARGS: "AXET_ACP_SERVE_ARGS",
  BRIDGE_GOOSE_COMPAT: "AXET_ACP_GOOSE_COMPAT",
})) {
  if (env[current] !== undefined) env[legacy] = env[current];
}
if (args[0] === "acp") env.AXET_ACP_GOOSE_COMPAT = "1";
const debug = Boolean(env.AXET_ACP_DEBUG);
const log = (...parts) => {
  if (debug) process.stderr.write(`[axt-acp] ${parts.join(" ")}\n`);
};
const bin = env.AXET_CODE_BIN || "axet-code";
const cwd = env.AXET_ACP_CWD || process.cwd();
const tokens = new TokenProvider({ bin, env, log });

const adapter = new AxetAcpAgent({
  version,
  cwd,
  env,
  log,
  serveFactory: () => new ServeClient({ bin, cwd, env, tokens, log, args: env.AXET_ACP_SERVE_ARGS ? env.AXET_ACP_SERVE_ARGS.split(" ") : [] }),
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
