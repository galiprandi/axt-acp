import { EventEmitter } from "node:events";
import { client, methods } from "@agentclientprotocol/sdk";
import { AcpBridgeAgent } from "../src/agent.mjs";

export const MODELS = [
  { provider: "aws_anthropic", model: "eu.anthropic.claude-sonnet-5-5", name: "Claude Sonnet 5.5", context_window: 200000 },
  { provider: "openai", model: "gpt-5.4-mini", name: "Gpt-5.4-mini" },
  { provider: "openai", model: "gpt-image-2.6", name: "image" },
];

export class FakeServe extends EventEmitter {
  constructor(script = {}, cwd = process.cwd()) {
    super();
    this.cwd = cwd;
    this.calls = [];
    this.script = {
      initialize: () => ({
        state: "needs_project",
        user: { project_ids: ["p1"] },
        agent: "coder",
        agents: [
          { id: "coder", name: "Coder", mode: "primary" },
          { id: "security", name: "Security", mode: "all" },
          { id: "helper", name: "Helper", mode: "subagent" },
        ],
        model: { large: MODELS[0] },
        workspace: { id: "ws_default", path: cwd },
      }),
      "project/select": () => ({ models: MODELS, model: { large: MODELS[0] }, state: "ready" }),
      "session/new": () => ({ session: { id: "s1", title: "", message_count: 0, cost: 0 } }),
      "command/list": () => ({ commands: [{ id: "review", name: "review", arguments: [{ id: "target", title: "target" }] }], mcp_prompts: [] }),
      ...script,
    };
    this.tokens = { get: async () => ({ access_token: "token" }) };
  }

  start() {}

  async call(method, params = {}, ws) {
    this.calls.push({ method, params, ws });
    const handler = this.script[method];
    if (!handler) return {};
    return handler(params, ws, this);
  }

  async close() {}

  notify(method, params) {
    this.emit("notification", method, params);
  }

  callsOf(method) {
    return this.calls.filter((c) => c.method === method);
  }
}

export async function withAgent(script, run, { elicitation = false, permissionAnswer, elicitationAnswer, cwd, tokenError, env = {} } = {}) {
  const serve = new FakeServe(script, cwd);
  if (tokenError) {
    serve.tokens.get = async () => {
      throw tokenError instanceof Error ? tokenError : new Error(tokenError);
    };
  }
  const adapter = new AcpBridgeAgent({ serveFactory: () => serve, cwd: serve.cwd, version: "test", env });
  const updates = [];
  const permissionRequests = [];
  const elicitations = [];
  const app = client({ name: "test-client" })
    .onNotification(methods.client.session.update, (ctx) => {
      updates.push(ctx.params.update);
    })
    .onRequest(methods.client.session.requestPermission, (ctx) => {
      permissionRequests.push(ctx.params);
      const answer = permissionAnswer ? permissionAnswer(ctx.params) : { outcome: "selected", optionId: "allow" };
      return { outcome: answer };
    })
    .onRequest(methods.client.elicitation.create, (ctx) => {
      elicitations.push(ctx.params);
      return elicitationAnswer ? elicitationAnswer(ctx.params) : { action: "cancel" };
    });
  const agentApp = adapter.build();
  return app.connectWith(agentApp, async (agent) => {
    const init = await agent.request(methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities: elicitation ? { elicitation: { form: {} } } : {},
      clientInfo: { name: "test-client", version: "0" },
    });
    return run({ agent, serve, adapter, updates, permissionRequests, elicitations, init });
  });
}

export const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

export function message(partial) {
  return { id: "m1", session_id: "s1", role: "assistant", parts: [], rev: 1, finished: false, created_at: 1, updated_at: 1, ...partial };
}
