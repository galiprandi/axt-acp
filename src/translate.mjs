import path from "node:path";

const RESULT_LIMIT = 10_000;
const READ_LIMIT = 4_000;

const TOOL_KINDS = {
  view: "read",
  ls: "read",
  read_docx: "read",
  read_pdf: "read",
  read_xlsx: "read",
  glob: "search",
  grep: "search",
  code_graph: "search",
  lsp_references: "search",
  lsp_diagnostics: "read",
  sourcegraph: "search",
  edit: "edit",
  multiedit: "edit",
  write: "edit",
  write_docx: "edit",
  write_pdf: "edit",
  write_xlsx: "edit",
  bash: "execute",
  job_output: "execute",
  job_kill: "execute",
  fetch: "fetch",
  agentic_fetch: "fetch",
  download: "fetch",
  switch_agent: "switch_mode",
};

function truncate(text, limit) {
  if (typeof text !== "string") return "";
  if (text.length <= limit) return text;
  return text.slice(0, limit) + `\n... (${text.length - limit} more characters)`;
}

function parseJson(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function short(text, limit = 80) {
  const one = String(text ?? "").replace(/\s+/g, " ").trim();
  return one.length > limit ? one.slice(0, limit - 1) + "…" : one;
}

export function describeTool(name, input, cwd) {
  const args = input && typeof input === "object" ? input : {};
  const abs = (p) => (typeof p === "string" && p ? (path.isAbsolute(p) ? p : path.resolve(cwd || process.cwd(), p)) : undefined);
  const filePath = abs(args.file_path ?? args.path);
  const kind = TOOL_KINDS[name] ?? "other";
  let title = name;
  const locations = [];
  const diffs = [];

  switch (name) {
    case "view":
      title = `Read ${filePath ?? "file"}`;
      if (filePath) locations.push(typeof args.offset === "number" ? { path: filePath, line: args.offset + 1 } : { path: filePath });
      break;
    case "ls":
      title = `List ${abs(args.path) ?? "."}`;
      if (abs(args.path)) locations.push({ path: abs(args.path) });
      break;
    case "read_docx":
    case "read_pdf":
    case "read_xlsx":
      title = `Read ${filePath ?? "document"}`;
      if (filePath) locations.push({ path: filePath });
      break;
    case "glob":
      title = `Find files: ${short(args.pattern)}`;
      break;
    case "grep":
      title = `Search: ${short(args.pattern)}`;
      break;
    case "code_graph":
      title = `Code graph: ${short([args.query, args.name ?? args.path].filter(Boolean).join(" "))}`;
      break;
    case "lsp_references":
      title = `References: ${short(args.symbol)}`;
      break;
    case "lsp_diagnostics":
      title = filePath ? `Diagnostics ${filePath}` : "Diagnostics";
      break;
    case "sourcegraph":
      title = `Sourcegraph: ${short(args.query)}`;
      break;
    case "edit":
      title = `Edit ${filePath ?? "file"}`;
      if (filePath) {
        locations.push({ path: filePath });
        diffs.push({ type: "diff", path: filePath, oldText: args.old_string ?? null, newText: args.new_string ?? "" });
      }
      break;
    case "multiedit": {
      const edits = Array.isArray(args.edits) ? args.edits : [];
      title = `Edit ${filePath ?? "file"} (${edits.length} edits)`;
      if (filePath) {
        locations.push({ path: filePath });
        for (const edit of edits) {
          diffs.push({ type: "diff", path: filePath, oldText: edit.old_string ?? null, newText: edit.new_string ?? "" });
        }
      }
      break;
    }
    case "write":
      title = `Write ${filePath ?? "file"}`;
      if (filePath) {
        locations.push({ path: filePath });
        const body = args.content ?? args.new_content;
        if (typeof body === "string") diffs.push({ type: "diff", path: filePath, oldText: null, newText: body });
      }
      break;
    case "write_docx":
    case "write_pdf":
    case "write_xlsx":
      title = `Write ${filePath ?? "document"}`;
      if (filePath) locations.push({ path: filePath });
      break;
    case "bash":
      title = args.description ? short(args.description, 100) : `Run: ${short(args.command, 100)}`;
      break;
    case "job_output":
      title = `Background job output ${short(args.shell_id, 20)}`;
      break;
    case "job_kill":
      title = `Kill background job ${short(args.shell_id, 20)}`;
      break;
    case "fetch":
    case "agentic_fetch":
    case "download":
      title = `${name === "download" ? "Download" : "Fetch"} ${short(args.url, 100) || short(args.prompt, 100)}`;
      break;
    case "agent":
      title = `Delegate${args.subagent_type ? ` (${args.subagent_type})` : ""}: ${short(args.prompt, 80)}`;
      break;
    case "ask_user":
      title = `Question: ${short(args.question, 100)}`;
      break;
    case "switch_agent":
      title = `Switch to ${args.agent_id ?? "another agent"}`;
      break;
    default:
      if (name.startsWith("mcp_")) title = `${name.slice(4)}`;
  }
  return { kind, title, locations, diffs };
}

export function planFromTodos(todos) {
  const entries = (todos ?? []).map((todo) => ({
    content: todo.status === "in_progress" && todo.active_form ? todo.active_form : todo.content,
    priority: "medium",
    status: todo.status === "completed" ? "completed" : todo.status === "in_progress" ? "in_progress" : "pending",
  }));
  return { sessionUpdate: "plan", entries };
}

export class Translator {
  constructor({ cwd } = {}) {
    this.cwd = cwd;
    this.messages = new Map();
    this.tools = new Map();
  }

  processMessage(msg, { replay = false } = {}) {
    const updates = [];
    let state = this.messages.get(msg.id);
    const firstSight = !state;
    if (!state) {
      state = { parts: [] };
      this.messages.set(msg.id, state);
    }

    if (msg.role === "user") {
      if (replay && firstSight) {
        for (const part of msg.parts ?? []) {
          if (part.type === "text" && part.data?.text) {
            updates.push({
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: part.data.text },
              messageId: msg.id,
            });
          }
        }
      }
      return updates;
    }

    const parts = msg.parts ?? [];
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index];
      const slot = (state.parts[index] ??= { text: "" });
      const data = part.data ?? {};
      switch (part.type) {
        case "text":
          this.appendText(updates, slot, data.text, "agent_message_chunk", msg.id);
          break;
        case "reasoning":
          this.appendText(updates, slot, data.thinking, "agent_thought_chunk", msg.id);
          break;
        case "tool_call":
          this.toolCall(updates, data);
          break;
        case "tool_result":
          this.toolResult(updates, data);
          break;
        case "finish":
          if (data.reason === "error" && !slot.done) {
            slot.done = true;
            const detail = [data.message, data.details].filter(Boolean).join(": ");
            updates.push({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `\n\n**Error**${detail ? `: ${detail}` : ""}\n` },
              messageId: msg.id,
            });
          }
          break;
        default:
          break;
      }
    }
    return updates;
  }

  appendText(updates, slot, text, sessionUpdate, messageId) {
    if (typeof text !== "string" || !text) return;
    if (!text.startsWith(slot.text)) return;
    const delta = text.slice(slot.text.length);
    if (!delta) return;
    slot.text = text;
    updates.push({ sessionUpdate, content: { type: "text", text: delta }, messageId });
  }

  ensureTool(updates, id, name, input, finished) {
    let tool = this.tools.get(id);
    const parsed = parseJson(input);
    if (tool) {
      if (parsed && !tool.inputDone) this.refreshTool(tool, parsed);
      return tool;
    }
    tool = { id, name, hidden: name === "todos", emitted: false, inputDone: false, input: undefined, info: describeTool(name, parsed, this.cwd) };
    if (parsed) this.refreshTool(tool, parsed);
    this.tools.set(id, tool);
    if (!tool.hidden) {
      updates.push({
        sessionUpdate: "tool_call",
        toolCallId: id,
        title: tool.info.title,
        kind: tool.info.kind,
        status: finished ? "in_progress" : "pending",
        ...(tool.input !== undefined ? { rawInput: tool.input } : {}),
        ...(tool.info.locations.length ? { locations: tool.info.locations } : {}),
        ...(tool.info.diffs.length ? { content: tool.info.diffs } : {}),
      });
      tool.emitted = true;
      tool.inputDone = Boolean(parsed) && finished;
    }
    return tool;
  }

  refreshTool(tool, parsed) {
    tool.input = parsed;
    tool.info = describeTool(tool.name, parsed, this.cwd);
  }

  toolCall(updates, data) {
    const known = this.tools.get(data.id);
    const tool = this.ensureTool(updates, data.id, data.name, data.input, data.finished);
    if (known && data.finished && !tool.inputDone && !tool.hidden) {
      tool.inputDone = true;
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: tool.id,
        title: tool.info.title,
        kind: tool.info.kind,
        status: "in_progress",
        ...(tool.input !== undefined ? { rawInput: tool.input } : {}),
        ...(tool.info.locations.length ? { locations: tool.info.locations } : {}),
        ...(tool.info.diffs.length ? { content: tool.info.diffs } : {}),
      });
    }
  }

  toolResult(updates, data) {
    const known = this.tools.get(data.tool_call_id);
    const tool = this.ensureTool(updates, data.tool_call_id, data.name ?? "tool", undefined, true);
    if (tool.hidden) return;
    const failed = data.is_error === true;
    const limit = tool.info.kind === "read" ? READ_LIMIT : RESULT_LIMIT;
    const text = truncate(typeof data.content === "string" ? data.content : JSON.stringify(data.content ?? ""), limit);
    const update = {
      sessionUpdate: "tool_call_update",
      toolCallId: tool.id,
      status: failed ? "failed" : "completed",
      rawOutput: text,
    };
    if (failed || !tool.info.diffs.length) {
      if (text) update.content = [{ type: "content", content: { type: "text", text } }];
    }
    if (!known) update.title = tool.info.title;
    updates.push(update);
  }

  markToolStatus(toolCallId, status, name = "tool") {
    const updates = [];
    const tool = this.ensureTool(updates, toolCallId, name, undefined, true);
    if (tool.hidden) return updates;
    updates.push({ sessionUpdate: "tool_call_update", toolCallId, status });
    return updates;
  }

  ensureToolForPermission(toolCallId, toolName, params) {
    const updates = [];
    const existing = this.tools.get(toolCallId);
    if (existing) return { updates, tool: existing };
    const tool = this.ensureTool(updates, toolCallId, toolName, params, true);
    return { updates, tool };
  }
}
