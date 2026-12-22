import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agent, methods, RequestError, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { BackendExecutableNotFoundError, ServeError } from "./serve-client.mjs";
import { Translator, describeTool, planFromTodos } from "./translate.mjs";
import { booleanEnv, envValue } from "./env.mjs";

const PAGE_SIZE = 100;
const SUPPORTED_ATTACHMENT_EXT = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".docx", ".pdf", ".xlsx", ".go", ".js", ".ts", ".tsx", ".jsx", ".py", ".rb", ".rs",
  ".java", ".c", ".cpp", ".h", ".hpp", ".cs", ".swift", ".kt", ".scala", ".html", ".css", ".scss", ".less", ".json", ".yaml",
  ".yml", ".toml", ".xml", ".sql", ".sh", ".bash", ".ps1", ".bat", ".cmd", ".md", ".txt", ".log", ".cfg", ".ini", ".env",
]);
const MIME_EXT = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "application/pdf": ".pdf" };
const APPROVAL_OPTIONS = [
  { value: "ask", name: "Ask before running tools", description: "Tool permissions are requested from the editor" },
  { value: "auto", name: "Auto-approve tools", description: "Run tools without asking (the agent's own rules still apply)" },
];

export function normPath(p) {
  const resolved = path.resolve(String(p));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isoFromEpoch(value) {
  if (!value) return undefined;
  const ms = value > 1e12 ? value : value * 1000;
  return new Date(ms).toISOString();
}

function splitModel(value) {
  const index = String(value).indexOf("/");
  return index < 0 ? { provider: "", model: value } : { provider: value.slice(0, index), model: value.slice(index + 1) };
}

export function stopReasonFrom(reason, cancelled) {
  if (cancelled) return "cancelled";
  switch (String(reason ?? "").toLowerCase()) {
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "max_tokens":
    case "length":
      return "max_tokens";
    case "max_turn_requests":
      return "max_turn_requests";
    case "refusal":
      return "refusal";
    default:
      return "end_turn";
  }
}

function mapServeError(err) {
  if (!(err instanceof ServeError)) return err instanceof Error ? RequestError.internalError(undefined, err.message) : err;
  switch (err.dataCode) {
    case "auth_required":
    case "forbidden_user":
      return RequestError.authRequired(undefined, err.message);
    case "not_found":
      return RequestError.resourceNotFound(err.message);
    case "unsupported_protocol_version":
    case "update_required":
      return RequestError.internalError(undefined, err.message);
    default:
      return RequestError.internalError(undefined, err.message);
  }
}

export function buildPrompt(blocks, { cwd } = {}) {
  const texts = [];
  const attachments = [];
  const context = [];
  for (const block of blocks ?? []) {
    switch (block.type) {
      case "text":
        texts.push(block.text);
        break;
      case "image": {
        const ext = MIME_EXT[block.mimeType] ?? ".png";
        attachments.push({ name: `image-${attachments.length + 1}${ext}`, mime_type: block.mimeType, data_base64: block.data });
        break;
      }
      case "resource_link": {
        const local = localPath(block.uri, cwd);
        if (local && SUPPORTED_ATTACHMENT_EXT.has(path.extname(local).toLowerCase()) && fs.existsSync(local)) {
          attachments.push({ path: local, name: block.name });
        } else {
          texts.push(`[${block.name ?? block.uri}](${block.uri})`);
        }
        break;
      }
      case "resource": {
        const resource = block.resource ?? {};
        if (typeof resource.text === "string") {
          context.push(`<context uri="${resource.uri ?? ""}">\n${resource.text}\n</context>`);
        } else if (typeof resource.blob === "string") {
          const name = path.basename(String(resource.uri ?? "")) || `resource-${attachments.length + 1}`;
          attachments.push({ name, mime_type: resource.mimeType, data_base64: resource.blob });
        }
        break;
      }
      default:
        break;
    }
  }
  let text = [...texts, ...context].join("\n\n").trim();
  if (!text && attachments.length) text = "See the attached files.";
  return { text, attachments };
}

function localPath(uri, cwd) {
  if (typeof uri !== "string") return undefined;
  if (uri.startsWith("file://")) {
    try {
      return fileURLToPath(uri);
    } catch {
      return undefined;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(uri) || /^[a-z]+:[^\\/]/i.test(uri)) return undefined;
  return path.isAbsolute(uri) ? uri : cwd ? path.resolve(cwd, uri) : undefined;
}

export class AcpBridgeAgent {
  constructor({ serveFactory, log = () => {}, version = "0.1.0", env = process.env, cwd = process.cwd() } = {}) {
    this.serveFactory = serveFactory;
    this.log = log;
    this.version = version;
    this.env = env;
    this.defaultCwd = cwd;
    this.client = null;
    this.clientCaps = {};
    this.gooseCompatibility = booleanEnv(envValue(this.env, "BRIDGE_GOOSE_COMPAT", "AXET_ACP_GOOSE_COMPAT"), false);
    this.serve = null;
    this.serveReady = null;
    this.sessions = new Map();
    this.parents = new Map();
    this.workspaces = new Map();
    this.models = [];
    this.agents = [];
    this.defaults = { agent: "coder", model: null };
    this.projectId = null;
    this.approvals = booleanEnv(envValue(this.env, "BRIDGE_YOLO", "AXET_ACP_YOLO"), true) ? "auto" : "ask";
    this.lastActive = null;
  }

  build() {
    const app = agent({ name: "axt-acp" });
    app.onConnect((connection) => {
      this.client = connection.client;
      connection.closed.then(() => this.shutdown());
    });
    app.onRequest(methods.agent.initialize, (ctx) => this.initialize(ctx.params));
    app.onRequest(methods.agent.authenticate, (ctx) => this.authenticate(ctx.params));
    app.onRequest(methods.agent.session.new, (ctx) => this.newSession(ctx.params));
    app.onRequest(methods.agent.session.load, (ctx) => this.loadSession(ctx.params, { replay: true }));
    app.onRequest(methods.agent.session.resume, (ctx) => this.loadSession(ctx.params, { replay: false }));
    app.onRequest(methods.agent.session.list, (ctx) => this.listSessions(ctx.params));
    app.onRequest(methods.agent.session.delete, (ctx) => this.deleteSession(ctx.params));
    app.onRequest(methods.agent.session.close, (ctx) => this.closeSession(ctx.params));
    app.onRequest(methods.agent.session.setTitle, (ctx) => this.setTitle(ctx.params));
    app.onRequest(methods.agent.session.setMode, (ctx) => this.setMode(ctx.params));
    app.onRequest(methods.agent.session.setConfigOption, (ctx) => this.setConfigOption(ctx.params));
    app.onRequest(methods.agent.session.prompt, (ctx) => this.prompt(ctx.params, ctx.signal));
    app.onNotification(methods.agent.session.cancel, (ctx) => this.cancel(ctx.params.sessionId));
    return app;
  }

  async shutdown() {
    const serve = this.serve;
    this.serve = null;
    this.serveReady = null;
    if (serve) await serve.close().catch(() => {});
  }

  async initialize(params) {
    this.clientCaps = params.clientCapabilities ?? {};
    this.ensureServe().catch((err) => this.log("warm-up failed:", err.message));
    return {
      protocolVersion: Math.min(params.protocolVersion ?? PROTOCOL_VERSION, PROTOCOL_VERSION),
      agentInfo: { name: "axt-acp", title: "Agent stdio bridge", version: this.version },
      authMethods: [
        {
          id: "backend-login",
          name: "Backend sign-in",
          description: "Uses the external CLI's existing session. Sign in with the backend CLI before connecting.",
        },
      ],
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { list: {}, delete: {}, title: {}, resume: {}, close: {} },
      },
    };
  }

  async authenticate() {
    await this.resetServe();
    await this.ensureServe();
    return {};
  }

  async resetServe() {
    const serve = this.serve;
    this.serve = null;
    this.serveReady = null;
    if (serve) await serve.close().catch(() => {});
  }

  ensureServe() {
    if (this.serveReady) return this.serveReady;
    const ready = this.startServe();
    this.serveReady = ready;
    ready.catch(() => {
      if (this.serveReady === ready) this.resetServe();
    });
    return ready;
  }

  async startServe() {
    const serve = this.serveFactory();
    this.serve = serve;
    serve.on("notification", (method, params) => this.onServeNotification(method, params));
    serve.on("exit", (info) => {
      this.log("backend serve exited", info.code ?? info.signal);
      if (this.serve === serve) {
        this.serve = null;
        this.serveReady = null;
        for (const s of this.sessions.values()) this.failRunning(s, new Error("backend serve exited"));
      }
    });
    serve.start();
    let token;
    try {
      token = await serve.tokens.get();
    } catch (err) {
      if (err instanceof BackendExecutableNotFoundError) {
        throw RequestError.internalError({ code: "backend_executable_not_found", executable: err.executable }, err.message);
      }
      throw RequestError.authRequired(undefined, err.message);
    }
    let init;
    try {
      init = await serve.call("initialize", {
        protocol_version: 1,
        client_info: { name: "axt-acp", version: this.version },
        auth: token,
        options: { skip_permission_requests: this.approvals === "auto" },
      });
    } catch (err) {
      throw mapServeError(err);
    }
    this.serverInfo = init.server_info;
    this.defaultWorkspace = init.workspace;
    this.defaults.agent = init.agent ?? this.defaults.agent;
    this.defaults.model = init.model?.large ?? null;
    this.agents = (init.agents ?? []).filter((a) => a.mode !== "subagent" && !a.hidden);
    const projectId = envValue(this.env, "BRIDGE_PROJECT_ID", "AXET_ACP_PROJECT_ID") || init.project?.id || init.user?.project_ids?.[0];
    this.projectId = projectId;
    if (init.state === "needs_project" || !init.project) {
      if (!projectId) throw RequestError.internalError(undefined, "no backend project available for this user");
      const selected = await serve.call("project/select", { project_id: projectId }).catch((err) => {
        throw mapServeError(err);
      });
      this.models = selected.models ?? [];
      this.defaults.model = selected.model?.large ?? this.defaults.model;
    } else {
      const list = await serve.call("model/list", {});
      this.models = list.models ?? [];
    }
    this.models = this.models.filter((m) => !/image/i.test(m.model));
    const configuredModel = envValue(this.env, "BRIDGE_MODEL", "AXET_ACP_MODEL");
    if (configuredModel) {
      const wanted = splitModel(configuredModel);
      this.defaults.model = this.models.find((m) => m.provider === wanted.provider && m.model === wanted.model) ?? this.defaults.model;
    }
    this.workspaces.set(normPath(init.workspace?.path ?? this.defaultCwd), { id: undefined, path: init.workspace?.path ?? this.defaultCwd });
    return serve;
  }

  async workspaceFor(cwd) {
    const serve = await this.ensureServe();
    const key = normPath(cwd);
    const known = this.workspaces.get(key);
    if (known) return known.id;
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw RequestError.invalidParams(undefined, `cwd does not exist: ${cwd}`);
    }
    let opened;
    try {
      opened = await serve.call("workspace/open", { path: cwd, project_id: this.projectId });
      if (opened.state === "needs_project" && this.projectId) {
        await serve.call("project/select", { project_id: this.projectId }, opened.workspace.id);
      }
    } catch (err) {
      throw mapServeError(err);
    }
    this.workspaces.set(key, { id: opened.workspace.id, path: cwd });
    return opened.workspace.id;
  }

  async rpc(method, params, ws) {
    const serve = await this.ensureServe();
    try {
      return await serve.call(method, params, ws);
    } catch (err) {
      throw mapServeError(err);
    }
  }

  modeState(s) {
    const available = this.agents.map((a) => ({ id: a.id, name: a.name ?? a.id, description: a.description ?? null }));
    if (!available.length) return null;
    return { currentModeId: s.agentId, availableModes: available };
  }

  configOptions(s) {
    const options = [];
    if (this.agents.length) {
      options.push({
        id: this.gooseCompatibility ? "agent" : "mode",
        name: "Agent",
        description: "Primary agent that leads the conversation",
        category: this.gooseCompatibility ? "_bridge_agent" : "mode",
        type: "select",
        currentValue: s.agentId,
        options: this.agents.map((a) => ({ value: a.id, name: a.name ?? a.id, description: a.description ?? null })),
      });
    }
    if (this.models.length) {
      const current = s.model ?? this.defaults.model;
      options.push({
        id: "model",
        name: "Model",
        description: "Model used by the agent",
        category: "model",
        type: "select",
        currentValue: current ? `${current.provider}/${current.model}` : `${this.models[0].provider}/${this.models[0].model}`,
        options: this.models.map((m) => ({ value: `${m.provider}/${m.model}`, name: m.name || m.model, description: m.provider_name || m.provider })),
      });
    }
    options.push({
      id: this.gooseCompatibility ? "mode" : "approvals",
      name: "Tool approvals",
      description: "Whether tools run after asking you or automatically",
      category: this.gooseCompatibility ? "mode" : "_bridge_approvals",
      type: "select",
      currentValue: this.gooseCompatibility ? (this.approvals === "ask" ? "approve" : "auto") : this.approvals,
      options: this.gooseCompatibility
        ? APPROVAL_OPTIONS.map((option) => ({ ...option, value: option.value === "ask" ? "approve" : option.value }))
        : APPROVAL_OPTIONS,
    });
    return options;
  }

  registerSession(info, cwd, ws) {
    const s = {
      id: info.id,
      cwd,
      ws,
      translator: new Translator({ cwd }),
      running: false,
      cancelRequested: false,
      queue: Promise.resolve(),
      idleWaiters: [],
      abort: new AbortController(),
      agentId: info.binding?.agent_id || this.defaults.agent,
      model: info.binding?.model ?? null,
      title: info.title ?? "",
      todosJson: JSON.stringify(info.todos ?? []),
      cost: info.cost ?? 0,
      contextWindow: 0,
    };
    this.sessions.set(s.id, s);
    return s;
  }

  async newSession(params) {
    this.requireAbsolute(params.cwd);
    const ws = await this.workspaceFor(params.cwd);
    const res = await this.rpc("session/new", {}, ws);
    const s = this.registerSession(res.session, params.cwd, ws);
    setTimeout(() => this.announceCommands(s).catch((err) => this.log("commands:", err.message)), 0);
    return this.sessionState(s);
  }

  sessionState(s) {
    const state = { sessionId: s.id, configOptions: this.configOptions(s) };
    const modes = this.modeState(s);
    if (modes) state.modes = modes;
    return state;
  }

  requireAbsolute(cwd) {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw RequestError.invalidParams(undefined, "cwd must be an absolute path");
  }

  async announceCommands(s) {
    const res = await this.rpc("command/list", { agent_id: s.agentId }, s.ws);
    const commands = (res.commands ?? []).map((c) => ({
      name: c.name,
      description: c.name,
      ...(c.arguments?.length ? { input: { hint: c.arguments.map((a) => a.title || a.id).join(" ") } } : {}),
    }));
    this.send(s, { sessionUpdate: "available_commands_update", availableCommands: commands });
  }

  async loadSession(params, { replay }) {
    this.requireAbsolute(params.cwd);
    const ws = await this.workspaceFor(params.cwd);
    const res = await this.rpc("session/load", { session_id: params.sessionId }, ws);
    let s = this.sessions.get(params.sessionId);
    if (!s) s = this.registerSession(res.session, params.cwd, ws);
    s.title = res.session.title ?? s.title;
    s.agentId = res.resolved?.agent_id ?? s.agentId;
    s.model = res.resolved?.model ?? s.model;
    s.contextWindow = res.context?.context_window ?? res.resolved?.model?.context_window ?? 0;
    s.translator = new Translator({ cwd: params.cwd });
    for (const msg of res.messages ?? []) {
      if (msg.is_summary_message) continue;
      const updates = s.translator.processMessage(msg, { replay: true });
      if (replay) for (const update of updates) this.send(s, update);
    }
    if (replay && res.session.todos?.length) this.send(s, planFromTodos(res.session.todos));
    if (res.context?.context_window) {
      this.send(s, { sessionUpdate: "usage_update", used: res.context.tokens ?? 0, size: res.context.context_window });
    }
    await s.queue;
    for (const permission of res.pending?.permissions ?? []) this.onPermissionRequested(permission);
    for (const question of res.pending?.questions ?? []) this.onAskUserRequested(question);
    setTimeout(() => this.announceCommands(s).catch(() => {}), 0);
    return this.sessionState(s);
  }

  async listSessions(params) {
    await this.ensureServe();
    let targets;
    if (params.cwd) {
      this.requireAbsolute(params.cwd);
      targets = [{ id: await this.workspaceFor(params.cwd), path: params.cwd }];
    } else {
      targets = [...this.workspaces.values()];
    }
    const infos = [];
    for (const target of targets) {
      const res = await this.rpc("session/list", {}, target.id).catch((err) => {
        this.log("session/list failed:", err.message);
        return { sessions: [] };
      });
      for (const session of res.sessions ?? []) {
        infos.push({
          sessionId: session.id,
          cwd: target.path,
          title: session.title || null,
          updatedAt: isoFromEpoch(session.updated_at) ?? null,
          sortKey: session.updated_at ?? 0,
        });
      }
    }
    infos.sort((a, b) => b.sortKey - a.sortKey);
    const offset = params.cursor ? Number.parseInt(params.cursor, 10) || 0 : 0;
    const page = infos.slice(offset, offset + PAGE_SIZE).map(({ sortKey, ...info }) => info);
    const result = { sessions: page };
    if (offset + PAGE_SIZE < infos.length) result.nextCursor = String(offset + PAGE_SIZE);
    return result;
  }

  session(id) {
    const s = this.sessions.get(id);
    if (!s) throw RequestError.sessionNotFound(id);
    return s;
  }

  async deleteSession(params) {
    const s = this.sessions.get(params.sessionId);
    let ws = s?.ws;
    if (!s) ws = await this.findWorkspaceOfSession(params.sessionId);
    if (s?.running) await this.cancel(s.id);
    await this.rpc("session/delete", { session_id: params.sessionId }, ws);
    this.sessions.delete(params.sessionId);
    return {};
  }

  async findWorkspaceOfSession(sessionId) {
    for (const target of this.workspaces.values()) {
      const res = await this.rpc("session/list", {}, target.id).catch(() => ({ sessions: [] }));
      if ((res.sessions ?? []).some((x) => x.id === sessionId)) return target.id;
    }
    return undefined;
  }

  async closeSession(params) {
    const s = this.sessions.get(params.sessionId);
    if (!s) return {};
    if (s.running) await this.cancel(s.id);
    await s.queue;
    this.sessions.delete(s.id);
    return {};
  }

  async setTitle(params) {
    const title = String(params.title ?? "").trim();
    if (!title) throw RequestError.invalidParams(undefined, "title is empty");
    const s = this.sessions.get(params.sessionId);
    const ws = s ? s.ws : await this.findWorkspaceOfSession(params.sessionId);
    const res = await this.rpc("session/rename", { session_id: params.sessionId, title }, ws);
    if (s) s.title = res.session?.title ?? title;
    return { title: res.session?.title ?? title };
  }

  async bind(s, { agentId, model }) {
    const nextAgent = agentId ?? s.agentId;
    const nextModel = model ?? s.model ?? this.defaults.model;
    const binding = { session_id: s.id, agent_id: nextAgent };
    if (nextModel) binding.model = { provider: nextModel.provider, model: nextModel.model };
    await this.rpc("session/bind", binding, s.ws);
    s.agentId = nextAgent;
    if (model) s.model = model;
  }

  async setMode(params) {
    const s = this.session(params.sessionId);
    if (!this.agents.some((a) => a.id === params.modeId)) throw RequestError.invalidParams(undefined, `unknown mode ${params.modeId}`);
    await this.bind(s, { agentId: params.modeId });
    this.send(s, { sessionUpdate: "current_mode_update", currentModeId: s.agentId });
    this.send(s, { sessionUpdate: "config_option_update", configOptions: this.configOptions(s) });
    return {};
  }

  async setConfigOption(params) {
    const s = this.session(params.sessionId);
    const value = params.value;
    if (this.gooseCompatibility && params.configId === "mode") {
      if (value !== "approve" && value !== "auto") throw RequestError.invalidParams(undefined, `unsupported Goose permission mode ${value}`);
      await this.rpc("permission/set_skip", { skip: value === "auto" });
      this.approvals = value === "approve" ? "ask" : "auto";
      return { configOptions: this.configOptions(s) };
    }
    switch (params.configId) {
      case "mode":
      case "agent":
        if (!this.agents.some((a) => a.id === value)) throw RequestError.invalidParams(undefined, `unknown agent ${value}`);
        await this.bind(s, { agentId: value });
        this.send(s, { sessionUpdate: "current_mode_update", currentModeId: s.agentId });
        break;
      case "model": {
        const wanted = splitModel(value);
        const model = this.models.find((m) => m.provider === wanted.provider && m.model === wanted.model);
        if (!model) throw RequestError.invalidParams(undefined, `unknown model ${value}`);
        await this.bind(s, { model });
        break;
      }
      case "approvals":
        if (!APPROVAL_OPTIONS.some((o) => o.value === value)) throw RequestError.invalidParams(undefined, `unknown value ${value}`);
        await this.rpc("permission/set_skip", { skip: value === "auto" });
        this.approvals = value;
        break;
      default:
        throw RequestError.invalidParams(undefined, `unknown config option ${params.configId}`);
    }
    return { configOptions: this.configOptions(s) };
  }

  send(s, update) {
    if (!this.client) return;
    s.queue = s.queue
      .then(() => this.client.notify(methods.client.session.update, { sessionId: s.id, update }))
      .catch((err) => this.log("session/update failed:", err?.message ?? err));
  }

  failRunning(s, err) {
    if (!s.running) return;
    s.runError = err;
    for (const resolve of s.idleWaiters.splice(0)) resolve();
  }

  async cancel(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.cancelRequested = true;
    s.abort.abort();
    s.abort = new AbortController();
    if (s.running) await this.rpc("session/cancel", { session_id: s.id }, s.ws).catch((err) => this.log("cancel failed:", err.message));
  }

  async prompt(params, signal) {
    const s = this.session(params.sessionId);
    if (s.running) throw RequestError.invalidRequest(undefined, "a prompt is already running in this session");
    let { text, attachments } = buildPrompt(params.prompt, { cwd: s.cwd });
    if (!text) throw RequestError.invalidParams(undefined, "the prompt is empty");
    if (text.startsWith("/")) {
      const resolved = await this.rpc("command/resolve", { input: text, agent_id: s.agentId }, s.ws).catch(() => null);
      if (resolved?.matched && resolved.content) text = resolved.content;
    }
    s.running = true;
    s.cancelRequested = false;
    s.runError = null;
    this.lastActive = s;
    const onAbort = () => this.cancel(s.id);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const body = { session_id: s.id, text };
      if (attachments.length) body.attachments = attachments;
      if (s.agentId) body.agent_id = s.agentId;
      if (s.model) body.model = { provider: s.model.provider, model: s.model.model };
      const result = await this.rpc("session/prompt", body, s.ws);
      if (result.queued) await new Promise((resolve) => s.idleWaiters.push(resolve));
      if (s.runError) throw RequestError.internalError(undefined, s.runError.message);
      await s.queue;
      this.finishUsage(s, result);
      await s.queue;
      return { stopReason: stopReasonFrom(result.stop_reason, s.cancelRequested) };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      s.running = false;
    }
  }

  finishUsage(s, result) {
    const usage = result.usage;
    const size = usage?.context_window || result.resolved?.model?.context_window || s.contextWindow;
    if (!usage || !size) return;
    s.contextWindow = size;
    const update = { sessionUpdate: "usage_update", used: usage.prompt_tokens + usage.completion_tokens, size };
    if (s.cost > 0) update.cost = { amount: s.cost, currency: "USD" };
    this.send(s, update);
  }

  rootSession(sessionId) {
    let current = sessionId;
    for (let depth = 0; depth < 16; depth++) {
      const direct = this.sessions.get(current);
      if (direct) return direct;
      const parent = this.parents.get(current);
      if (!parent) break;
      current = parent;
    }
    if (this.lastActive && this.sessions.get(this.lastActive.id)) return this.lastActive;
    return [...this.sessions.values()].find((x) => x.running) ?? null;
  }

  onServeNotification(method, params) {
    try {
      switch (method) {
        case "message/event":
          return this.onMessageEvent(params);
        case "session/event":
          return this.onSessionEvent(params);
        case "session/status":
          return this.onSessionStatus(params);
        case "mission/agent_event":
          if (params.agent?.parent_session_id) this.parents.set(params.agent.session_id, params.agent.parent_session_id);
          return;
        case "permission/requested":
          return this.onPermissionRequested(params);
        case "ask_user/requested":
          return this.onAskUserRequested(params);
        default:
          return;
      }
    } catch (err) {
      this.log(`notification ${method} failed:`, err?.message ?? err);
    }
  }

  onMessageEvent(params) {
    const msg = params.message;
    const s = this.sessions.get(msg?.session_id);
    if (!s) return;
    for (const update of s.translator.processMessage(msg)) this.send(s, update);
  }

  onSessionEvent(params) {
    const info = params.session;
    if (!info) return;
    if (info.parent_session_id) this.parents.set(info.id, info.parent_session_id);
    const s = this.sessions.get(info.id);
    if (!s) return;
    s.cost = info.cost ?? s.cost;
    if (info.title && info.title !== s.title) {
      s.title = info.title;
      this.send(s, { sessionUpdate: "session_info_update", title: info.title, updatedAt: isoFromEpoch(info.updated_at) ?? null });
    }
    const todosJson = JSON.stringify(info.todos ?? []);
    if (todosJson !== s.todosJson) {
      s.todosJson = todosJson;
      this.send(s, planFromTodos(info.todos));
    }
  }

  onSessionStatus(params) {
    const s = this.sessions.get(params.session_id);
    if (s && !params.busy) for (const resolve of s.idleWaiters.splice(0)) resolve();
  }

  async onPermissionRequested(p) {
    const s = this.rootSession(p.session_id);
    if (!s) {
      await this.respondPermission(p, "deny");
      return;
    }
    const { updates, tool } = s.translator.ensureToolForPermission(p.tool_call_id, p.tool_name, p.params);
    for (const update of updates) this.send(s, update);
    const info = tool?.info ?? describeTool(p.tool_name, p.params, s.cwd);
    const toolCall = {
      toolCallId: p.tool_call_id,
      title: p.description || info.title,
      kind: info.kind,
      status: "pending",
      rawInput: p.params,
      ...(info.locations.length ? { locations: info.locations } : {}),
      ...(info.diffs.length ? { content: info.diffs } : {}),
    };
    await s.queue;
    let decision = "deny";
    try {
      const response = await this.client.request(
        methods.client.session.requestPermission,
        {
          sessionId: s.id,
          toolCall,
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "allow_session", name: "Allow for this session", kind: "allow_always" },
            { optionId: "deny", name: "Reject", kind: "reject_once" },
          ],
        },
        { cancellationSignal: s.abort.signal },
      );
      if (response.outcome?.outcome === "selected") {
        const picked = response.outcome.optionId;
        decision = ["allow", "allow_session"].includes(picked) ? picked : "deny";
      }
    } catch (err) {
      this.log("permission request failed:", err?.message ?? err);
    }
    await this.respondPermission(p, decision);
  }

  async respondPermission(p, decision) {
    try {
      await this.rpc("permission/respond", { request_id: p.id, decision }, p.workspace_id && this.wsIsSecondary(p.workspace_id) ? p.workspace_id : undefined);
    } catch (err) {
      if (decision === "allow_session") {
        this.log("allow_session rejected by serve, retrying as allow:", err.message);
        await this.respondPermission(p, "allow");
        return;
      }
      this.log("permission/respond failed:", err.message);
    }
  }

  wsIsSecondary(id) {
    return [...this.workspaces.values()].some((w) => w.id === id);
  }

  async onAskUserRequested(q) {
    const s = this.rootSession(q.session_id);
    if (!s) {
      await this.respondQuestion(q, { canceled: true });
      return;
    }
    await s.queue;
    let reply = { canceled: true };
    try {
      reply = this.clientCaps.elicitation?.form ? await this.askViaElicitation(s, q) : await this.askViaPermission(s, q);
    } catch (err) {
      this.log("ask_user failed:", err?.message ?? err);
    }
    await this.respondQuestion(q, reply);
  }

  async askViaElicitation(s, q) {
    const labels = (q.options ?? []).map((o) => o.label);
    const properties = {};
    if (labels.length && q.multi_select) {
      properties.answer = {
        type: "array",
        title: q.header || "Options",
        items: { anyOf: q.options.map((o) => ({ const: o.label, title: o.description ? `${o.label} - ${o.description}` : o.label })) },
      };
    } else if (labels.length) {
      properties.answer = {
        type: "string",
        title: q.header || "Options",
        oneOf: q.options.map((o) => ({ const: o.label, title: o.description ? `${o.label} - ${o.description}` : o.label })),
      };
    }
    properties.custom = { type: "string", title: labels.length ? "Other answer" : q.header || "Answer" };
    const response = await this.client.request(
      methods.client.elicitation.create,
      {
        mode: "form",
        sessionId: s.id,
        toolCallId: q.tool_call_id,
        message: q.question,
        requestedSchema: { type: "object", properties, ...(labels.length ? {} : { required: ["custom"] }) },
      },
      { cancellationSignal: s.abort.signal },
    );
    if (response.action !== "accept") return { canceled: true };
    const content = response.content ?? {};
    const custom = typeof content.custom === "string" ? content.custom.trim() : "";
    if (custom) return { answers: [custom], custom: true };
    const answer = content.answer;
    const answers = Array.isArray(answer) ? answer : answer ? [answer] : [];
    return answers.length ? { answers, custom: false } : { canceled: true };
  }

  async askViaPermission(s, q) {
    const options = (q.options ?? []).slice(0, 8).map((o, index) => ({
      optionId: `option-${index}`,
      name: o.description ? `${o.label} - ${o.description}` : o.label,
      kind: "allow_once",
    }));
    options.push({ optionId: "cancel", name: "Skip", kind: "reject_once" });
    const response = await this.client.request(
      methods.client.session.requestPermission,
      {
        sessionId: s.id,
        toolCall: { toolCallId: q.tool_call_id, title: q.question, kind: "other", status: "pending" },
        options,
      },
      { cancellationSignal: s.abort.signal },
    );
    if (response.outcome?.outcome !== "selected") return { canceled: true };
    const index = options.findIndex((o) => o.optionId === response.outcome.optionId);
    const label = q.options?.[index]?.label;
    return label ? { answers: [label], custom: false } : { canceled: true };
  }

  async respondQuestion(q, reply) {
    try {
      await this.rpc(
        "ask_user/respond",
        { request_id: q.id, ...reply },
        q.workspace_id && this.wsIsSecondary(q.workspace_id) ? q.workspace_id : undefined,
      );
    } catch (err) {
      this.log("ask_user/respond failed:", err.message);
    }
  }
}
