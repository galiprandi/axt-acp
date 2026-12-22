import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { client, methods, ndJsonStream } from "@agentclientprotocol/sdk";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cwd = process.env.LIVE_CWD || path.resolve(root, "..", "..");
const decision = process.env.LIVE_DECISION || "allow_session";

const child = spawn(process.execPath, [path.join(root, "bin", "axt-acp.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, BRIDGE_CWD: cwd },
});
const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));

const updates = [];
const permissions = [];
const app = client({ name: "live-test" })
  .onNotification(methods.client.session.update, (ctx) => {
    updates.push(ctx.params.update);
  })
  .onRequest(methods.client.session.requestPermission, (ctx) => {
    permissions.push(ctx.params);
    console.log("PERMISSION", ctx.params.toolCall.title, ctx.params.options.map((o) => o.optionId).join("/"));
    return { outcome: { outcome: "selected", optionId: decision } };
  });

const show = (update) => {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "user_message_chunk":
      return `${update.sessionUpdate}: ${update.content.text.replace(/\s+/g, " ").slice(0, 100)}`;
    case "tool_call":
    case "tool_call_update":
      return `${update.sessionUpdate}: ${update.toolCallId.slice(-6)} ${update.kind ?? ""} ${update.status ?? ""} ${update.title ?? ""}`;
    default:
      return `${update.sessionUpdate}: ${JSON.stringify(update).slice(0, 120)}`;
  }
};

let failed = false;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "OK  " : "FAIL"} ${label} ${extra}`);
  if (!ok) failed = true;
};

try {
  await app.connectWith(stream, async (agent) => {
    const init = await agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "live-test", version: "0" } });
    check("initialize", init.agentInfo.name === "axt-acp");

    const created = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    check("session/new", Boolean(created.sessionId), created.sessionId);
    const model = created.configOptions.find((o) => o.id === "model");
    check("models offered", model.options.length > 1, `${model.options.length} models, current ${model.currentValue}`);
    check("modes offered", created.modes.availableModes.length >= 1, created.modes.availableModes.map((m) => m.id).join(","));

    const first = await agent.request(methods.agent.session.prompt, {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Usa la herramienta view para leer AGENTS.md en la raiz del repo y responde en una sola linea de que trata." }],
    });
    check("prompt 1 end_turn", first.stopReason === "end_turn", first.stopReason);
    console.log(updates.map(show).join("\n"));
    check("got tool_call", updates.some((u) => u.sessionUpdate === "tool_call"));
    check("tool completed", updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));
    check("got answer text", updates.some((u) => u.sessionUpdate === "agent_message_chunk"));

    updates.length = 0;
    const second = await agent.request(methods.agent.session.prompt, {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Usa la herramienta fetch (format text) para leer https://example.com y dime el titulo de la pagina. Nada mas." }],
    });
    check("prompt 2 end_turn", second.stopReason === "end_turn", second.stopReason);
    console.log(updates.map(show).join("\n"));
    check("permission requested and answered", permissions.length >= 1, `${permissions.length} request(s)`);

    const listed = await agent.request(methods.agent.session.list, { cwd });
    check("session/list contains session", listed.sessions.some((s) => s.sessionId === created.sessionId), `${listed.sessions.length} sessions`);

    updates.length = 0;
    const loaded = await agent.request(methods.agent.session.load, { sessionId: created.sessionId, cwd, mcpServers: [] });
    check("session/load replay", updates.some((u) => u.sessionUpdate === "user_message_chunk") && updates.some((u) => u.sessionUpdate === "agent_message_chunk"), `${updates.length} updates`);
    check("load returns options", loaded.configOptions.length >= 2);

    await agent.request(methods.agent.session.delete, { sessionId: created.sessionId });
    const after = await agent.request(methods.agent.session.list, { cwd });
    check("session/delete", !after.sessions.some((s) => s.sessionId === created.sessionId));
  });
} catch (err) {
  console.error(`ERROR ${err.message}`);
  failed = true;
}

child.stdin.end();
setTimeout(() => child.kill(), 3000).unref();
process.exit(failed ? 1 : 0);
