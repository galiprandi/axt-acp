import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { methods } from "@agentclientprotocol/sdk";
import { buildPrompt, stopReasonFrom } from "../src/agent.mjs";
import { withAgent, message, tick, MODELS } from "../support/harness.mjs";
import { BackendExecutableNotFoundError, ServeClient, TokenProvider } from "../src/serve-client.mjs";
import { booleanEnv, splitShellArgs } from "../src/env.mjs";

const cwd = process.cwd();

const reply = (id) => ({ session: { id, title: "", message_count: 0, cost: 0 } });

test("initialize advertises the supported ACP capabilities", async () => {
  await withAgent({}, async ({ init }) => {
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentInfo.name, "axt-acp");
    const caps = init.agentCapabilities;
    assert.equal(caps.loadSession, true);
    assert.equal(caps.promptCapabilities.image, true);
    assert.equal(caps.promptCapabilities.embeddedContext, true);
    for (const key of ["list", "delete", "title", "resume", "close"]) assert.ok(caps.sessionCapabilities[key], key);
    assert.equal(init.authMethods[0].id, "backend-login");
  });
});

test("session/new returns modes (agents) and config options (agent, model, approvals)", async () => {
  await withAgent({}, async ({ agent, serve, updates }) => {
    const res = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    assert.equal(res.sessionId, "s1");
    assert.deepEqual(res.modes.availableModes.map((m) => m.id), ["coder", "security"]);
    assert.equal(res.modes.currentModeId, "coder");
    const byId = Object.fromEntries(res.configOptions.map((o) => [o.id, o]));
    assert.equal(byId.model.category, "model");
    assert.equal(byId.model.currentValue, "aws_anthropic/eu.anthropic.claude-sonnet-5-5");
    assert.equal(byId.model.options.length, MODELS.length - 1);
    assert.equal(byId.mode.category, "mode");
    assert.equal(byId.approvals.currentValue, "auto");
    assert.equal(serve.callsOf("project/select")[0].params.project_id, "p1");
    assert.equal(serve.callsOf("initialize")[0].params.auth.access_token, "token");
    await tick(30);
    const commands = updates.find((u) => u.sessionUpdate === "available_commands_update");
    assert.equal(commands.availableCommands[0].name, "review");
  });
});

test("prompt streams text, tool calls, permissions and returns end_turn", async () => {
  const script = {
    "session/prompt": async (params, ws, serve) => {
      serve.notify("session/status", { session_id: "s1", busy: true, queue_length: 0 });
      serve.notify("message/event", { event: "created", message: message({ id: "u", role: "user", parts: [{ type: "text", data: { text: params.text } }] }) });
      serve.notify("message/event", { event: "created", message: message({ id: "a1", parts: [{ type: "tool_call", data: { id: "t1", name: "write", input: "", finished: false } }] }) });
      const input = JSON.stringify({ file_path: `${cwd}/x.txt`, content: "hola" });
      serve.notify("message/event", { event: "updated", message: message({ id: "a1", rev: 2, parts: [{ type: "tool_call", data: { id: "t1", name: "write", input, finished: true } }] }) });
      serve.notify("permission/requested", { id: "perm1", session_id: "s1", tool_call_id: "t1", tool_name: "write", description: "Create file x.txt", params: { file_path: `${cwd}/x.txt` } });
      await new Promise((resolve) => {
        const timer = setInterval(() => {
          if (serve.callsOf("permission/respond").length) {
            clearInterval(timer);
            resolve();
          }
        }, 5);
      });
      serve.notify("message/event", { event: "created", message: message({ id: "r1", role: "tool", parts: [{ type: "tool_result", data: { tool_call_id: "t1", name: "write", content: "written" } }] }) });
      serve.notify("message/event", { event: "created", message: message({ id: "a2", parts: [{ type: "text", data: { text: "Listo" } }] }) });
      serve.notify("session/event", { event: "updated", session: { id: "s1", title: "Crear archivo", cost: 0.5, todos: [{ content: "uno", status: "in_progress", active_form: "Haciendo uno" }] } });
      return { session_id: "s1", stop_reason: "end_turn", usage: { prompt_tokens: 1000, completion_tokens: 50, cost: 0, context_window: 200000 } };
    },
  };
  await withAgent(script, async ({ agent, serve, updates, permissionRequests }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    const res = await agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "crea x.txt" }] });
    assert.equal(res.stopReason, "end_turn");

    assert.equal(permissionRequests.length, 1);
    assert.equal(permissionRequests[0].toolCall.toolCallId, "t1");
    assert.equal(permissionRequests[0].toolCall.title, "Create file x.txt");
    assert.deepEqual(permissionRequests[0].options.map((o) => o.kind), ["allow_once", "allow_always", "reject_once"]);
    assert.equal(serve.callsOf("permission/respond")[0].params.decision, "allow");

    const kinds = updates.filter((u) => u.sessionUpdate !== "available_commands_update").map((u) => u.sessionUpdate);
    assert.deepEqual(kinds, ["tool_call", "tool_call_update", "tool_call_update", "agent_message_chunk", "session_info_update", "plan", "usage_update"]);
    const completed = updates.find((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed");
    assert.equal(completed.toolCallId, "t1");
    const diff = updates.find((u) => u.sessionUpdate === "tool_call_update" && u.content?.[0]?.type === "diff");
    assert.equal(diff.content[0].newText, "hola");
    const usage = updates.find((u) => u.sessionUpdate === "usage_update");
    assert.deepEqual([usage.used, usage.size, usage.cost.amount], [1050, 200000, 0.5]);
    assert.equal(updates.find((u) => u.sessionUpdate === "plan").entries[0].content, "Haciendo uno");
    assert.equal(updates.find((u) => u.sessionUpdate === "session_info_update").title, "Crear archivo");
  });
});

test("permission choices map to serve decisions", async () => {
  for (const [optionId, expected] of [["allow_session", "allow_session"], ["deny", "deny"]]) {
    const script = {
      "session/prompt": async (params, ws, serve) => {
        serve.notify("permission/requested", { id: "p", session_id: "s1", tool_call_id: "t", tool_name: "bash", params: { command: "ls" } });
        await tick(40);
        return { session_id: "s1", stop_reason: "end_turn" };
      },
    };
    await withAgent(script, async ({ agent, serve }) => {
      await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
      await agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "x" }] });
      assert.equal(serve.callsOf("permission/respond")[0].params.decision, expected);
    }, { permissionAnswer: () => ({ outcome: "selected", optionId }) });
  }
});

test("a cancelled permission request denies the tool", async () => {
  const script = {
    "session/prompt": async (params, ws, serve) => {
      serve.notify("permission/requested", { id: "p", session_id: "s1", tool_call_id: "t", tool_name: "bash", params: { command: "ls" } });
      await tick(40);
      return { session_id: "s1", stop_reason: "end_turn" };
    },
  };
  await withAgent(script, async ({ agent, serve }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    await agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "x" }] });
    assert.equal(serve.callsOf("permission/respond")[0].params.decision, "deny");
  }, { permissionAnswer: () => ({ outcome: "cancelled" }) });
});

test("session/cancel forwards to serve and the prompt ends cancelled", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const script = {
    "session/prompt": async () => {
      await gate;
      return { session_id: "s1", stop_reason: "canceled" };
    },
    "session/cancel": () => {
      release();
      return {};
    },
  };
  await withAgent(script, async ({ agent, serve }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    const pending = agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "largo" }] });
    await tick(30);
    await agent.notify(methods.agent.session.cancel, { sessionId: "s1" });
    const res = await pending;
    assert.equal(res.stopReason, "cancelled");
    assert.equal(serve.callsOf("session/cancel")[0].params.session_id, "s1");
  });
});

test("ask_user uses elicitation when the client supports it", async () => {
  const script = {
    "session/prompt": async (params, ws, serve) => {
      serve.notify("ask_user/requested", { id: "q1", session_id: "s1", tool_call_id: "tq", question: "Which DB?", header: "DB", options: [{ label: "pg" }, { label: "mysql", description: "legacy" }] });
      await tick(40);
      return { session_id: "s1", stop_reason: "end_turn" };
    },
  };
  await withAgent(script, async ({ agent, serve, elicitations }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    await agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "x" }] });
    assert.equal(elicitations[0].mode, "form");
    assert.equal(elicitations[0].message, "Which DB?");
    assert.deepEqual(elicitations[0].requestedSchema.properties.answer.oneOf.map((o) => o.const), ["pg", "mysql"]);
    const reply = serve.callsOf("ask_user/respond")[0].params;
    assert.deepEqual([reply.request_id, reply.answers, reply.custom], ["q1", ["mysql"], false]);
  }, { elicitation: true, elicitationAnswer: () => ({ action: "accept", content: { answer: "mysql" } }) });
});

test("ask_user free-text answers are flagged custom, declines cancel", async () => {
  const script = {
    "session/prompt": async (params, ws, serve) => {
      serve.notify("ask_user/requested", { id: "q1", session_id: "s1", tool_call_id: "tq", question: "Name?" });
      await tick(40);
      return { session_id: "s1", stop_reason: "end_turn" };
    },
  };
  await withAgent(script, async ({ agent, serve }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    await agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "x" }] });
    const reply = serve.callsOf("ask_user/respond")[0].params;
    assert.deepEqual([reply.answers, reply.custom], [["Ana"], true]);
  }, { elicitation: true, elicitationAnswer: () => ({ action: "accept", content: { custom: "Ana" } }) });
  await withAgent(script, async ({ agent, serve }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    await agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "x" }] });
    assert.equal(serve.callsOf("ask_user/respond")[0].params.canceled, true);
  }, { elicitation: true, elicitationAnswer: () => ({ action: "decline" }) });
});

test("ask_user falls back to a permission-style choice without elicitation", async () => {
  const script = {
    "session/prompt": async (params, ws, serve) => {
      serve.notify("ask_user/requested", { id: "q1", session_id: "s1", tool_call_id: "tq", question: "Which DB?", options: [{ label: "pg" }, { label: "mysql" }] });
      await tick(40);
      return { session_id: "s1", stop_reason: "end_turn" };
    },
  };
  await withAgent(script, async ({ agent, serve, permissionRequests }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    await agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "x" }] });
    assert.equal(permissionRequests[0].toolCall.title, "Which DB?");
    assert.deepEqual(serve.callsOf("ask_user/respond")[0].params.answers, ["pg"]);
  }, { permissionAnswer: () => ({ outcome: "selected", optionId: "option-0" }) });
});

test("permission requests from delegate sessions reach the root session", async () => {
  const script = {
    "session/prompt": async (params, ws, serve) => {
      serve.notify("session/event", { event: "created", session: { id: "child", parent_session_id: "s1", title: "", cost: 0 } });
      serve.notify("permission/requested", { id: "p", session_id: "child", tool_call_id: "tc", tool_name: "bash", params: { command: "ls" } });
      await tick(40);
      return { session_id: "s1", stop_reason: "end_turn" };
    },
  };
  await withAgent(script, async ({ agent, serve, permissionRequests }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    await agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "x" }] });
    assert.equal(permissionRequests[0].sessionId, "s1");
    assert.equal(serve.callsOf("permission/respond")[0].params.request_id, "p");
  });
});

test("model, agent and approvals can be changed through config options", async () => {
  await withAgent({}, async ({ agent, serve, updates }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    const model = await agent.request(methods.agent.session.setConfigOption, { sessionId: "s1", configId: "model", value: "openai/gpt-5.4-mini" });
    const bind = serve.callsOf("session/bind")[0].params;
    assert.deepEqual(bind.model, { provider: "openai", model: "gpt-5.4-mini" });
    assert.equal(bind.agent_id, "coder");
    assert.equal(model.configOptions.find((o) => o.id === "model").currentValue, "openai/gpt-5.4-mini");

    const mode = await agent.request(methods.agent.session.setConfigOption, { sessionId: "s1", configId: "mode", value: "security" });
    assert.equal(mode.configOptions.find((o) => o.id === "mode").currentValue, "security");
    assert.equal(serve.callsOf("session/bind")[1].params.model.model, "gpt-5.4-mini");

    await agent.request(methods.agent.session.setMode, { sessionId: "s1", modeId: "coder" });
    assert.ok(updates.some((u) => u.sessionUpdate === "current_mode_update" && u.currentModeId === "coder"));

    const approvals = await agent.request(methods.agent.session.setConfigOption, { sessionId: "s1", configId: "approvals", value: "auto" });
    assert.equal(serve.callsOf("permission/set_skip")[0].params.skip, true);
    assert.equal(approvals.configOptions.find((o) => o.id === "approvals").currentValue, "auto");

    await assert.rejects(agent.request(methods.agent.session.setConfigOption, { sessionId: "s1", configId: "model", value: "nope/none" }), /unknown model/);
  });
});

test("YOLO defaults to automatic approval and can be disabled explicitly", async () => {
  for (const [setting, expected] of [[undefined, true], ["0", false], ["false", false], ["1", true]]) {
    const env = { BRIDGE_GOOSE_COMPAT: "1", BRIDGE_YOLO: setting };
    await withAgent({}, async ({ agent, serve }) => {
      const created = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
      assert.equal(serve.callsOf("initialize")[0].params.options.skip_permission_requests, expected);
      assert.equal(created.configOptions.find((option) => option.id === "mode").currentValue, expected ? "auto" : "approve");
      await agent.request(methods.agent.session.setConfigOption, { sessionId: created.sessionId, configId: "mode", value: "approve" });
      assert.equal(serve.callsOf("permission/set_skip")[0].params.skip, false);
    }, { env });
  }
});

test("Goose compatibility separates agent selection from permission mode", async () => {
  await withAgent({}, async ({ agent, serve, adapter }) => {
    adapter.gooseCompatibility = true;
    const created = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    const options = Object.fromEntries(created.configOptions.map((option) => [option.id, option]));
    assert.equal(options.agent.currentValue, "coder");
    assert.equal(options.mode.category, "mode");
    assert.equal(options.mode.currentValue, "auto");
    assert.deepEqual(options.mode.options.map((option) => option.value), ["approve", "auto"]);

    const full = await agent.request(methods.agent.session.setConfigOption, { sessionId: "s1", configId: "mode", value: "auto" });
    assert.equal(full.configOptions.find((option) => option.id === "mode").currentValue, "auto");
    assert.equal(serve.callsOf("permission/set_skip")[0].params.skip, true);
    await agent.request(methods.agent.session.setConfigOption, { sessionId: "s1", configId: "agent", value: "security" });
    assert.equal(serve.callsOf("session/bind")[0].params.agent_id, "security");

    const ask = await agent.request(methods.agent.session.setConfigOption, { sessionId: "s1", configId: "mode", value: "approve" });
    assert.equal(ask.configOptions.find((option) => option.id === "mode").currentValue, "approve");
    assert.equal(serve.callsOf("permission/set_skip")[1].params.skip, false);
    await assert.rejects(agent.request(methods.agent.session.setConfigOption, { sessionId: "s1", configId: "mode", value: "smart_approve" }), /unsupported Goose permission mode/);
    assert.equal(serve.callsOf("permission/set_skip").length, 2);
  });
});

test("session/list merges workspaces, filters by cwd and paginates", async () => {
  const sessions = Array.from({ length: 150 }, (_, i) => ({ id: `s${i}`, title: `t${i}`, updated_at: 1000 + i }));
  const script = { "session/list": () => ({ sessions }), "workspace/open": () => ({ workspace: { id: "ws2", path: "/other" }, state: "ready" }) };
  await withAgent(script, async ({ agent }) => {
    const first = await agent.request(methods.agent.session.list, {});
    assert.equal(first.sessions.length, 100);
    assert.equal(first.sessions[0].sessionId, "s149");
    assert.equal(first.sessions[0].cwd, cwd);
    assert.ok(first.nextCursor);
    const second = await agent.request(methods.agent.session.list, { cursor: first.nextCursor });
    assert.equal(second.sessions.length, 50);
    assert.equal(second.nextCursor, undefined);
  });
});

test("session/load replays the history and registers the session", async () => {
  const history = {
    session: { id: "old", title: "Antigua", todos: [{ content: "a", status: "pending" }] },
    messages: [
      message({ id: "u1", session_id: "old", role: "user", parts: [{ type: "text", data: { text: "hola" } }] }),
      message({ id: "a1", session_id: "old", parts: [{ type: "tool_call", data: { id: "t1", name: "bash", input: JSON.stringify({ command: "ls" }), finished: true } }, { type: "text", data: { text: "hecho" } }] }),
      message({ id: "r1", session_id: "old", role: "tool", parts: [{ type: "tool_result", data: { tool_call_id: "t1", name: "bash", content: "a.txt" } }] }),
    ],
    resolved: { agent_id: "security", model: MODELS[0] },
    context: { tokens: 1200, context_window: 200000, percent: 1 },
    pending: {},
  };
  await withAgent({ "session/load": () => history }, async ({ agent, updates }) => {
    const res = await agent.request(methods.agent.session.load, { sessionId: "old", cwd, mcpServers: [] });
    assert.equal(res.modes.currentModeId, "security");
    const kinds = updates.filter((u) => u.sessionUpdate !== "available_commands_update").map((u) => u.sessionUpdate);
    assert.deepEqual(kinds, ["user_message_chunk", "tool_call", "agent_message_chunk", "tool_call_update", "plan", "usage_update"]);
    const resume = await agent.request(methods.agent.session.resume, { sessionId: "old", cwd });
    assert.equal(resume.sessionId, "old");
  });
});

test("resume does not replay the history", async () => {
  const history = {
    session: { id: "old", title: "Antigua" },
    messages: [message({ id: "u1", session_id: "old", role: "user", parts: [{ type: "text", data: { text: "hola" } }] })],
    pending: {},
  };
  await withAgent({ "session/load": () => history }, async ({ agent, updates }) => {
    await agent.request(methods.agent.session.resume, { sessionId: "old", cwd });
    assert.equal(updates.filter((u) => u.sessionUpdate === "user_message_chunk").length, 0);
  });
});

test("delete, close and title are forwarded", async () => {
  await withAgent({ "session/rename": (p) => ({ session: { id: p.session_id, title: p.title } }) }, async ({ agent, serve }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    const renamed = await agent.request(methods.agent.session.setTitle, { sessionId: "s1", title: "  Nuevo  " });
    assert.equal(renamed.title, "Nuevo");
    assert.equal(serve.callsOf("session/rename")[0].params.title, "Nuevo");
    await agent.request(methods.agent.session.close, { sessionId: "s1" });
    await assert.rejects(agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "x" }] }));
    await agent.request(methods.agent.session.delete, { sessionId: "s1" });
    assert.equal(serve.callsOf("session/delete")[0].params.session_id, "s1");
  });
});

test("prompts to unknown sessions and empty prompts are rejected", async () => {
  await withAgent({}, async ({ agent }) => {
    await assert.rejects(agent.request(methods.agent.session.prompt, { sessionId: "ghost", prompt: [{ type: "text", text: "x" }] }));
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    await assert.rejects(agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "  " }] }), /empty/);
  });
});

test("slash commands are resolved by serve before prompting", async () => {
  const script = {
    "command/resolve": (p) => ({ matched: p.input.startsWith("/review"), content: "Review this carefully: src" }),
    "session/prompt": () => ({ session_id: "s1", stop_reason: "end_turn" }),
  };
  await withAgent(script, async ({ agent, serve }) => {
    await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    await agent.request(methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "/review src" }] });
    assert.equal(serve.callsOf("session/prompt")[0].params.text, "Review this carefully: src");
  });
});

test("a different cwd opens its own workspace and routes calls to it", async () => {
  const other = process.platform === "win32" ? "C:\\Windows" : "/tmp";
  const script = {
    "workspace/open": () => ({ workspace: { id: "ws2", path: other }, state: "needs_project" }),
    "session/new": (p, ws) => reply(ws === "ws2" ? "s-other" : "s-default"),
    "session/prompt": () => ({ session_id: "s-other", stop_reason: "end_turn" }),
  };
  await withAgent(script, async ({ agent, serve }) => {
    const res = await agent.request(methods.agent.session.new, { cwd: other, mcpServers: [] });
    assert.equal(res.sessionId, "s-other");
    assert.equal(serve.callsOf("project/select").length, 2);
    assert.equal(serve.callsOf("project/select")[1].ws, "ws2");
    await agent.request(methods.agent.session.prompt, { sessionId: "s-other", prompt: [{ type: "text", text: "x" }] });
    assert.equal(serve.callsOf("session/prompt")[0].ws, "ws2");
    await assert.rejects(agent.request(methods.agent.session.new, { cwd: "relative/path", mcpServers: [] }), /absolute/);
  });
});

test("prompt content blocks become text and attachments", () => {
  const { text, attachments } = buildPrompt(
    [
      { type: "text", text: "mira esto" },
      { type: "image", data: "QUJD", mimeType: "image/png" },
      { type: "resource_link", uri: "https://example.com/doc", name: "doc" },
      { type: "resource", resource: { uri: "file:///a/b.ts", text: "const a = 1" } },
      { type: "resource", resource: { uri: "file:///a/c.png", blob: "QUJD", mimeType: "image/png" } },
    ],
    { cwd },
  );
  assert.match(text, /mira esto/);
  assert.match(text, /\[doc\]\(https:\/\/example\.com\/doc\)/);
  assert.match(text, /<context uri="file:\/\/\/a\/b\.ts">\nconst a = 1\n<\/context>/);
  assert.equal(attachments.length, 2);
  assert.deepEqual(attachments[0], { name: "image-1.png", mime_type: "image/png", data_base64: "QUJD" });
  assert.equal(attachments[1].name, "c.png");
});

test("stop reasons are mapped", () => {
  assert.equal(stopReasonFrom("canceled"), "cancelled");
  assert.equal(stopReasonFrom("end_turn"), "end_turn");
  assert.equal(stopReasonFrom(undefined), "end_turn");
  assert.equal(stopReasonFrom("end_turn", true), "cancelled");
  assert.equal(stopReasonFrom("max_tokens"), "max_tokens");
});

test("backend executable defaults and can be overridden", () => {
  assert.equal(new TokenProvider({ env: {} }).bin, "axet-code");
  assert.equal(new TokenProvider({ env: { AXET_CODE_BIN: "legacy-backend" } }).bin, "legacy-backend");
  assert.equal(new TokenProvider({ env: { AXET_CODE_BIN: "legacy-backend", BRIDGE_BACKEND_BIN: "custom-backend" } }).bin, "custom-backend");
  assert.equal(new ServeClient({ env: {} }).bin, "axet-code");
  assert.equal(new ServeClient({ env: { AXET_CODE_BIN: "legacy-backend" } }).bin, "legacy-backend");
  assert.equal(new ServeClient({ env: { AXET_CODE_BIN: "legacy-backend", BRIDGE_BACKEND_BIN: "custom-backend" } }).bin, "custom-backend");
});

test("boolean environment values use consistent parsing", () => {
  for (const value of ["1", "true", "yes", "on"]) assert.equal(booleanEnv(value, false), true);
  for (const value of ["0", "false", "no", "off"]) assert.equal(booleanEnv(value, true), false);
  assert.equal(booleanEnv("unexpected", true), true);
  assert.equal(booleanEnv(undefined, false), false);
});

test("legacy environment aliases are supported and bridge variables win", async () => {
  const env = {
    AXET_ACP_GOOSE_COMPAT: "true",
    AXET_ACP_YOLO: "0",
    AXET_ACP_PROJECT_ID: "legacy-project",
    BRIDGE_PROJECT_ID: "bridge-project",
    AXET_ACP_MODEL: "openai/gpt-5.4-mini",
  };
  await withAgent({}, async ({ agent, serve }) => {
    const created = await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    assert.equal(serve.callsOf("initialize")[0].params.options.skip_permission_requests, false);
    assert.equal(serve.callsOf("project/select")[0].params.project_id, "bridge-project");
    assert.equal(created.configOptions.find((option) => option.id === "model").currentValue, "openai/gpt-5.4-mini");
    assert.equal(created.configOptions.find((option) => option.id === "mode").currentValue, "approve");
  }, { env });
});


test("serve arguments support shell-like quoting", () => {
  assert.deepEqual(splitShellArgs('--flag "two words"'), ["--flag", "two words"]);
  assert.deepEqual(splitShellArgs("  a\\ b  'c d' \"\" "), ["a b", "c d", ""]);
  assert.deepEqual(splitShellArgs("--x=1"), ["--x=1"]);
  assert.throws(() => splitShellArgs('"unterminated'), /unterminated double quote/);
});

test("token provider executes the backend token command", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "axt-acp-backend-"));
  try {
    const executable = path.join(dir, process.platform === "win32" ? "fake-backend.cmd" : "fake-backend");
    if (process.platform === "win32") {
      fs.writeFileSync(executable, '@echo off\r\nif "%~1"=="codex-token" (echo fake-token&exit /b 0)\r\nexit /b 1\r\n');
    } else {
      fs.writeFileSync(executable, '#!/bin/sh\nif [ "$1" = "codex-token" ]; then echo fake-token; exit 0; fi\nexit 1\n');
      fs.chmodSync(executable, 0o755);
    }
    const token = await new TokenProvider({ bin: executable, env: {} }).get();
    assert.equal(token.access_token, "fake-token");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing backend executable returns an actionable error", async () => {
  const provider = new TokenProvider({ bin: "/definitely/missing/backend-cli", env: {} });
  await assert.rejects(provider.get(), (err) => {
    assert.equal(err.name, "BackendExecutableNotFoundError");
    assert.match(err.message, /installed and available on PATH/);
    assert.match(err.message, /BRIDGE_BACKEND_BIN/);
    return true;
  });
});

test("a missing backend executable surfaces as an actionable ACP error", async () => {
  await withAgent(
    {},
    async ({ agent }) => {
      await tick(20);
      await assert.rejects(agent.request(methods.agent.session.new, { cwd, mcpServers: [] }), (err) => {
        assert.equal(err.code, -32603);
        assert.match(err.message, /backend executable not found/);
        assert.match(err.message, /BRIDGE_BACKEND_BIN/);
        return true;
      });
    },
    { tokenError: new BackendExecutableNotFoundError("missing-backend") },
  );
});

test("a missing backend session surfaces as auth_required", async () => {
  await withAgent(
    {},
    async ({ agent }) => {
      await tick(20);
      await assert.rejects(agent.request(methods.agent.session.new, { cwd, mcpServers: [] }), (err) => err.code === -32000);
    },
    { tokenError: "no backend session" },
  );
});
