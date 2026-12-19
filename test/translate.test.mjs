import test from "node:test";
import assert from "node:assert/strict";
import { Translator, describeTool, planFromTodos } from "../src/translate.mjs";
import { message } from "../support/harness.mjs";

const cwd = process.platform === "win32" ? "C:\\work" : "/work";

test("assistant text snapshots become incremental chunks", () => {
  const t = new Translator({ cwd });
  const a = t.processMessage(message({ parts: [{ type: "text", data: { text: "Hola" } }] }));
  const b = t.processMessage(message({ rev: 2, parts: [{ type: "text", data: { text: "Hola mundo" } }] }));
  const c = t.processMessage(message({ rev: 3, parts: [{ type: "text", data: { text: "Hola mundo" } }] }));
  assert.deepEqual(a.map((u) => u.content.text), ["Hola"]);
  assert.deepEqual(b.map((u) => u.content.text), [" mundo"]);
  assert.equal(c.length, 0);
  assert.equal(a[0].sessionUpdate, "agent_message_chunk");
  assert.equal(a[0].messageId, "m1");
});

test("reasoning parts become thought chunks and empty ones are skipped", () => {
  const t = new Translator({ cwd });
  const none = t.processMessage(message({ parts: [{ type: "reasoning", data: { thinking: "" } }] }));
  const some = t.processMessage(message({ rev: 2, parts: [{ type: "reasoning", data: { thinking: "pienso" } }] }));
  assert.equal(none.length, 0);
  assert.equal(some[0].sessionUpdate, "agent_thought_chunk");
  assert.equal(some[0].content.text, "pienso");
});

test("user messages are only replayed on load", () => {
  const t = new Translator({ cwd });
  const user = message({ id: "u1", role: "user", parts: [{ type: "text", data: { text: "hola" } }] });
  assert.equal(t.processMessage(user).length, 0);
  const t2 = new Translator({ cwd });
  const replayed = t2.processMessage(user, { replay: true });
  assert.equal(replayed[0].sessionUpdate, "user_message_chunk");
  assert.equal(t2.processMessage(user, { replay: true }).length, 0);
});

test("tool call lifecycle: pending, in_progress with input, completed", () => {
  const t = new Translator({ cwd });
  const file = process.platform === "win32" ? "C:/work/a.txt" : "/work/a.txt";
  const first = t.processMessage(message({ parts: [{ type: "tool_call", data: { id: "c1", name: "view", input: "", finished: false } }] }));
  assert.equal(first[0].sessionUpdate, "tool_call");
  assert.equal(first[0].status, "pending");
  assert.equal(first[0].kind, "read");

  const input = JSON.stringify({ file_path: file });
  const second = t.processMessage(message({ rev: 2, parts: [{ type: "tool_call", data: { id: "c1", name: "view", input, finished: true } }] }));
  assert.equal(second[0].sessionUpdate, "tool_call_update");
  assert.equal(second[0].status, "in_progress");
  assert.equal(second[0].title, `Read ${file}`);
  assert.deepEqual(second[0].locations, [{ path: file }]);

  const dup = t.processMessage(message({ rev: 3, parts: [{ type: "tool_call", data: { id: "c1", name: "view", input, finished: true } }] }));
  assert.equal(dup.length, 0);

  const done = t.processMessage({
    ...message({ id: "m2", role: "tool" }),
    parts: [{ type: "tool_result", data: { tool_call_id: "c1", name: "view", content: "contenido" } }],
  });
  assert.equal(done[0].status, "completed");
  assert.equal(done[0].content[0].content.text, "contenido");
});

test("edit tools expose diffs and keep them after the result", () => {
  const t = new Translator({ cwd });
  const file = process.platform === "win32" ? "C:/work/a.txt" : "/work/a.txt";
  const input = JSON.stringify({ file_path: file, old_string: "a", new_string: "b" });
  const [call] = t.processMessage(message({ parts: [{ type: "tool_call", data: { id: "c2", name: "edit", input, finished: true } }] }));
  assert.equal(call.kind, "edit");
  assert.deepEqual(call.content, [{ type: "diff", path: file, oldText: "a", newText: "b" }]);
  const [result] = t.processMessage({
    ...message({ id: "m2", role: "tool" }),
    parts: [{ type: "tool_result", data: { tool_call_id: "c2", name: "edit", content: "ok" } }],
  });
  assert.equal(result.status, "completed");
  assert.equal(result.content, undefined);
});

test("failed tool results are marked failed and keep their text", () => {
  const t = new Translator({ cwd });
  t.processMessage(message({ parts: [{ type: "tool_call", data: { id: "c3", name: "bash", input: JSON.stringify({ command: "false" }), finished: true } }] }));
  const [result] = t.processMessage({
    ...message({ id: "m2", role: "tool" }),
    parts: [{ type: "tool_result", data: { tool_call_id: "c3", name: "bash", content: "boom", is_error: true } }],
  });
  assert.equal(result.status, "failed");
  assert.equal(result.content[0].content.text, "boom");
});

test("todos tool calls are hidden (the plan comes from the session)", () => {
  const t = new Translator({ cwd });
  const updates = t.processMessage(message({ parts: [{ type: "tool_call", data: { id: "c4", name: "todos", input: "{}", finished: true } }] }));
  assert.equal(updates.length, 0);
  const result = t.processMessage({
    ...message({ id: "m2", role: "tool" }),
    parts: [{ type: "tool_result", data: { tool_call_id: "c4", name: "todos", content: "ok" } }],
  });
  assert.equal(result.length, 0);
});

test("error finish reasons surface to the user once", () => {
  const t = new Translator({ cwd });
  const parts = [{ type: "finish", data: { reason: "error", message: "rate limit" } }];
  const first = t.processMessage(message({ parts }));
  const second = t.processMessage(message({ rev: 2, parts }));
  assert.match(first[0].content.text, /rate limit/);
  assert.equal(second.length, 0);
});

test("multiedit yields one diff per edit and bash uses its description", () => {
  const info = describeTool("multiedit", { file_path: "/w/a.go", edits: [{ old_string: "1", new_string: "2" }, { old_string: "3", new_string: "4" }] }, "/w");
  assert.equal(info.diffs.length, 2);
  assert.equal(info.kind, "edit");
  assert.equal(describeTool("bash", { command: "ls", description: "List files" }, "/w").title, "List files");
  assert.equal(describeTool("mystery", {}, "/w").kind, "other");
});

test("todos map to plan entries", () => {
  const plan = planFromTodos([
    { content: "a", status: "completed" },
    { content: "b", status: "in_progress", active_form: "Doing b" },
    { content: "c", status: "blocked" },
  ]);
  assert.deepEqual(
    plan.entries.map((e) => [e.content, e.status]),
    [["a", "completed"], ["Doing b", "in_progress"], ["c", "pending"]],
  );
});
