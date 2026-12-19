import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { CodexAdapter } from "../src/adapter.js";
import { FakeRpc } from "./fake-rpc.js";

const sid = { session_id: "history" };
const message = { ...sid, parts: [{ type: "text" as const, text: "hello" }], client_msg_id: "first" };
const modes = { data: [{ name: "Default", mode: "default" }, { name: "Plan", mode: "plan" }] };
const model = (id: string, ...levels: string[]) => ({
  id, model: id, supportedReasoningEfforts: levels.map(reasoningEffort => ({ reasoningEffort })),
  defaultReasoningEffort: levels[0],
});
async function fixture(t: TestContext, config = {}, retry = false) {
  const rpc = new FakeRpc();
  rpc.willRespond("initialize", {});
  if (retry) rpc.willReject("model/list", "temporary failure");
  rpc.willRespond("model/list", { data: [...Array.from({length: 10}, (_, i) => model("m" + i, "low")),
    { ...model("recommended", "low"), isDefault: true }], nextCursor: "next" });
  rpc.willRespond("model/list", { data: [model("advanced", "medium", "xhigh")], nextCursor: null });
  rpc.willRespond("permissionProfile/list", { data: [] });
  rpc.willRespond("config/read", { config });
  const a = await CodexAdapter.connect({ rpc });
  t.after(() => a.close());
  const params = (method: string) => rpc.calls.find(c => c.method === method)?.params as any;
  return { a, rpc, params };
}

test("context recovers after a catalog failure, reads all pages and keeps Plan and configured effort", async t => {
  const { a, rpc } = await fixture(t, { model: "advanced", model_reasoning_effort: "xhigh" }, true);
  rpc.willRespond("collaborationMode/list", modes);
  const { selections } = await a.inspectContext({ draft_selections: { collaboration: "plan" } }, {});
  assert.equal(selections.find(s => s.id === "model")?.options?.length, 12);
  assert.deepEqual(selections.map(s => s.value), ["advanced", "xhigh", "default", "plan"]);
  assert.deepEqual(rpc.calls.filter(c => c.method === "model/list").map(c => c.params), [{}, {}, { cursor: "next" }]);
});

test("isDefault and actual started model take precedence over the first row", async t => {
  const { a, rpc } = await fixture(t);
  assert.equal((await a.inspectContext({}, {})).selections[0]?.value, "recommended");
  rpc.willRespond("thread/start", { thread: { id: "history" }, model: "custom", reasoningEffort: "high" });
  const { session } = await a.createSession({}, {});
  assert.equal(session.selections[0]?.value, "custom");
  assert.ok(session.selections[0]?.options?.some(o => o.value === "custom"));
  assert.equal(a["states"].get("history")?.modeOverridden, false);
});

test("invalid creation selections never start a thread, valid selections reach both RPCs", async t => {
  const { a, rpc, params } = await fixture(t);
  for (const selections of [{ mode: "wrong" }, { collaboration: "other" }, { model: "missing" },
    { model: "recommended", effort: "xhigh" }, { unknown: "x" }] as Record<string, string>[]) {
    await assert.rejects(a.createSession({ selections }, {}), { code: "invalid_argument" });
  }
  assert.equal(params("thread/start"), undefined);
  rpc.willRespond("thread/start", { thread: { id: "history" }, model: "advanced" });
  rpc.willRespond("collaborationMode/list", modes);
  rpc.willRespond("turn/start", { turn: { id: "t" } });
  await a.createSession({ selections: { effort: "xhigh", model: "advanced", mode: "auto", collaboration: "plan" } }, {});
  const start = params("thread/start");
  assert.deepEqual([start.approvalPolicy, start.sandbox, start.approvalsReviewer, start.model, start.config.model_reasoning_effort],
    ["on-request", "workspace-write", "auto_review", "advanced", "xhigh"]);
  await a.send(message, {});
  const sent = params("turn/start");
  assert.deepEqual([sent.approvalsReviewer, sent.collaborationMode.mode, sent.model, sent.effort],
    ["auto_review", "plan", "advanced", "xhigh"]);
});

test("selection updates validate against the new model and roll back all values on failure", async t => {
  const { a, rpc } = await fixture(t);
  rpc.willRespond("thread/start", { thread: { id: "history" }, model: "recommended" });
  await a.createSession({}, {});
  const change = (values: Record<string, string>) => a.setSelections({ ...sid, values }, {});
  const before = await change({ effort: "xhigh", model: "advanced" });
  assert.deepEqual(before.selections.map(s => s.value), ["advanced", "xhigh", "default"]);
  await assert.rejects(change({ mode: "bypass", model: "recommended", effort: "xhigh" }), { code: "invalid_argument" });
  await assert.rejects(change({ mode: "auto", other: "unknown" }), { code: "invalid_argument" });
  assert.deepEqual(await change({}), before);
});

test("first history send keeps displayed permissions and uses the resumed model in Plan", async t => {
  const { a, rpc, params } = await fixture(t);
  rpc.willRespond("thread/list", { data: [] });
  rpc.willRespond("thread/read", { thread: { id: "history", turns: [] } });
  rpc.willRespond("collaborationMode/list", modes);
  const { session } = await a.getSnapshot(sid, {});
  assert.equal(session.selections.find(s => s.id === "mode")?.value, "default");
  await a.setSelections({ ...sid, values: { collaboration: "plan" } }, {});
  rpc.willRespond("thread/resume", { thread: { id: "history" }, model: "external", reasoningEffort: "high",
    sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never" });
  rpc.willRespond("turn/start", { turn: { id: "t" } });
  await a.send(message, {});
  const sent = params("turn/start");
  assert.deepEqual([sent.approvalPolicy, sent.approvalsReviewer, sent.sandboxPolicy.type, sent.collaborationMode.settings.model],
    ["on-request", "user", "workspaceWrite", "external"]);
});

test("rewind to zero clears usage and children and tolerates a late notification with stale preview", async t => {
  const { a, rpc } = await fixture(t);
  const turn = { id: "old", status: "completed", items: [{ id: "spawn", type: "collabAgentToolCall", receiverThreadIds: ["child"] }] };
  const thread = { id: "history", turns: [turn] };
  rpc.willRespond("thread/list", { data: [] });
  rpc.willRespond("thread/read", { thread });
  await a.getSnapshot(sid, {});
  a.engine.updateSession("history", s => ({ ...s, usage: { input_tokens: 90 } }));
  assert.ok(a["children"].find("child"));
  rpc.willRespond("thread/resume", { thread, model: "advanced", reasoningEffort: "xhigh" });
  rpc.willRespond("thread/read", { thread });
  rpc.willRespond("thread/revert", { thread: { ...thread, turns: [] } });
  await a.rewindSession({ ...sid, after_turn_id: null }, {});
  const snap = a.engine.getSnapshot("history", 20, { includeCommands: true });
  assert.equal(snap.session.usage, undefined);
  assert.deepEqual(snap.session.selections.slice(0, 2).map(s => s.value), ["advanced", "xhigh"]);
  assert.equal(snap.session.commands.find(c => c.id === "compact")?.disabled, true);
  assert.equal(a["children"]["children"].has("child"), false);
  rpc.willRespond("thread/read", { thread: { ...thread, preview: "old", turns: [] } });
  rpc.push("thread/reverted", { threadId: "history" });
  await tick();
  assert.equal(rpc.calls.filter(c => c.method === "thread/resume").length, 1);
  assert.equal(a.engine.getTurns("history").length, 0);
  await assert.rejects(a.runCommand({ ...sid, command_id: "compact" }, {}), { code: "invalid_argument" });
});
