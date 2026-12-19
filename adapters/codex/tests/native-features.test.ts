import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { CodexAdapter } from "../src/adapter.js";
import { buildCodexCapabilities } from "../src/mapper.js";
import { CodexRpcError } from "../src/rpc.js";
import { FakeRpc } from "./fake-rpc.js";

const sid = { session_id: "parent" };
const turn = { threadId: "parent", turnId: "turn" };
const parts = [{ type: "text" as const, text: "hello" }];
async function setup(t: TestContext) {
  const rpc = new FakeRpc();
  rpc.willRespond("initialize", {});
  rpc.willRespond("model/list", { data: [] });
  rpc.willRespond("permissionProfile/list", { data: [] });
  rpc.willRespond("thread/start", { thread: { id: "parent" }, model: "test" });
  rpc.willRespond("skills/list", { data: [{ skills: [
    { name: "sample", path: "/sample", enabled: true },
    { name: "off", path: "/off", enabled: false },
  ] }] });
  rpc.willRespond("collaborationMode/list", { data: [{ mode: "default", name: "Default" }, { mode: "plan", name: "Plan" }] });
  rpc.willRespond("turn/start", { turn: { id: turn.turnId } });
  const a = await CodexAdapter.connect({ rpc });
  t.after(() => a.close());
  await a.createSession({}, {});
  const snapshot = () => a.engine.getSnapshot(sid.session_id, 50, { includeCommands: true });
  const start = () => a.send({ ...sid, parts, client_msg_id: "first" }, {});
  return { a, rpc, snapshot, start };
}

test("skills refresh per workspace, Plan settings and skills reach native input", async t => {
  const { a, rpc } = await setup(t);
  assert.deepEqual((await a.getCommands(sid, {})).commands.map(c => c.id), ["compact", "review", "skill:sample"]);
  await a.setSelections({ ...sid, values: { collaboration: "plan" } }, {});
  await a.runCommand({ ...sid, command_id: "skill:sample", args: "docs" }, {});
  const params = rpc.calls.find(c => c.method === "turn/start")!.params as any;
  assert.equal(params.collaborationMode.mode, "plan");
  assert.equal(params.collaborationMode.settings.model, "test");
  assert.deepEqual(params.input[0], { type: "skill", name: "sample", path: "/sample" });
  rpc.willRespond("skills/list", { data: [] });
  rpc.push("skills/changed", {});
  await tick();
  assert.equal((await a.getCommands(sid, {})).commands.some(c => c.source === "skill"), false);
});

test("native queue reflects remote edits, cancels and never replays on completion", async t => {
  const { a, rpc, snapshot, start } = await setup(t);
  await start();
  const entry = { id: "remote", input: parts, clientUserMessageId: "q" };
  rpc.willRespond("thread/queue/list", { data: [] });
  rpc.willRespond("thread/queue/add", { queuedSubmission: entry });
  rpc.willRespond("thread/queue/list", { data: [entry] });
  assert.deepEqual(await a.send({ ...sid, parts, client_msg_id: "q", delivery: "queue" }, {}), { outcome: "queued", queue_id: "remote" });
  rpc.willRespond("thread/queue/list", { data: [entry, { ...entry, id: "external", clientUserMessageId: "ext" }] });
  rpc.push("thread/queue/changed", turn);
  await tick();
  assert.equal(snapshot().queued.length, 2);
  rpc.willRespond("thread/queue/delete", { deleted: true });
  await a.cancelQueued({ ...sid, queue_id: "external" }, {});
  rpc.push("turn/completed", { ...turn, turn: { id: "turn", status: "completed" } });
  await tick();
  assert.equal(rpc.calls.filter(c => c.method === "turn/start").length, 1);
  rpc.willRespond("thread/queue/start", { turn: { id: "next" } });
  rpc.willRespond("thread/queue/list", { data: [] });
  assert.equal((await a.promoteQueued({ ...sid, queue_id: "remote", mode: "interrupt_and_send" }, {})).outcome, "started");
  assert.equal(snapshot().queued.length, 0);
});

test("rewind clears removed async questions, keeps lock and unsupported states distinct", async t => {
  const { a, rpc, start, snapshot } = await setup(t);
  await start();
  rpc.push("item/completed", { ...turn, item: { type: "agentMessage", id: "ask", questions: [{ title: "Question" }] } });
  rpc.push("turn/completed", { ...turn, turn: { id: "turn", status: "completed" } });
  assert.equal(snapshot().interactions.length, 1);
  rpc.willRespond("thread/read", { thread: { turns: [{ id: "turn" }] } });
  rpc.willRespond("thread/revert", {});
  await a.rewindSession({ ...sid, after_turn_id: null }, {});
  assert.equal(snapshot().interactions.length, 0);
  for (const flags of [{ locked: true }, { providerUnavailable: true }]) {
    const caps = buildCodexCapabilities({ ...flags, running: false });
    assert.deepEqual(caps.rewind, caps.send);
    assert.equal(buildCodexCapabilities({ ...flags, running: false, noRevert: true }).rewind.supported, false);
  }
});

test("child timeline is lazy, targeted and isolates child control and approvals", async t => {
  const { a, rpc, start, snapshot } = await setup(t);
  await start();
  rpc.push("item/started", { ...turn, item: { id: "spawn", type: "collabAgentToolCall", receiverThreadIds: ["child"] } });
  const target = { ...sid, slot_id: "subagent:child" };
  assert.ok(snapshot().turns[0]?.items.some(i => i.type === "slot_ref"));
  assert.equal(rpc.calls.filter(c => c.method === "thread/resume").length, 0);
  const record = { thread: { turns: [{ id: "ct", status: "inProgress", items: [{ id: "m", type: "agentMessage", text: "child output" }] }] } };
  rpc.willRespond("thread/read", record);
  rpc.willRespond("thread/resume", record);
  assert.match(JSON.stringify(await a.getSlot(target, {})), /child output/);
  const approval = rpc.serverRequest("item/commandExecution/requestApproval", { threadId: "child", turnId: "ct" });
  rpc.push("turn/completed", { ...turn, turn: { id: "turn", status: "completed" } });
  const it = snapshot().interactions[0]!;
  assert.equal(it.slot_id, target.slot_id);
  await a.interact({ ...sid, interaction_id: it.id, action_id: "deny" }, {});
  await approval;
  rpc.willRespond("thread/read", record);
  rpc.willRespond("turn/interrupt", {});
  await a.interrupt(target, {});
  assert.deepEqual(rpc.calls.at(-1)?.params, { threadId: "child", turnId: "ct" });
  await assert.rejects(a.getSlot({ ...sid, slot_id: "subagent:another" }, {}), /Unknown child/);
});

test("review, live file and MCP progress, generated files, terminal actions and plan text", async t => {
  const { a, rpc, snapshot } = await setup(t);
  rpc.willRespond("review/start", { turn: { id: "turn" } });
  await a.runCommand({ ...sid, command_id: "review" }, {});
  rpc.push("item/plan/delta", { ...turn, itemId: "plan", delta: "start here" });
  rpc.push("turn/diff/updated", { ...turn, diff: "+edit" });
  rpc.push("item/fileChange/patchUpdated", { ...turn, itemId: "file", changes: [{ path: "/file", diff: "+line" }] });
  rpc.push("item/fileChange/outputDelta", { ...turn, itemId: "file", delta: "writing" });
  rpc.push("item/started", { ...turn, item: { type: "mcpToolCall", id: "mcp" } });
  rpc.push("item/mcpToolCall/progress", { ...turn, itemId: "mcp", message: "searching" });
  for (const item of [
    { type: "enteredReviewMode", review: "Review" }, { type: "exitedReviewMode", review: "Done" },
    { type: "imageGeneration", status: "completed", savedPath: "/image.png", fileId: "file1", revisedPrompt: "sky", failure: null, generationId: "gen" },
    { type: "sleep", durationMs: 500 }, { type: "hookPrompt", fragments: [{ text: "hook instructions", hookRunId: "hook" }] },
    { type: "functionCallOutput", name: "example", namespace: "tools", output: [{ type: "input_text", text: "function result" }] },
  ]) rpc.push("item/completed", { ...turn, item: { ...item, id: item.type } });
  await a.getSnapshot(sid, {});
  const timeline = JSON.stringify(snapshot().turns);
  for (const text of ["start here", "writing", "searching", "Review finished", "/image.png", "Wait 0.5 s", "hook instructions", "function result"]) assert.ok(timeline.includes(text), text);
  assert.match(JSON.stringify(await a.getSlot({ ...sid, slot_id: "diff:turn" }, {})), /edit/);
  rpc.willRespond("thread/backgroundTerminals/list", { data: [{ processId: "p", command: "test" }] });
  await a.runSessionAction({ ...sid, action_id: "terminals" }, {});
  rpc.willRespond("thread/backgroundTerminals/terminate", { terminated: true });
  rpc.willRespond("thread/backgroundTerminals/list", { data: [] });
  await a.runSessionAction({ ...sid, action_id: "terminate:p" }, {});
  assert.equal((await a.getSlot({ ...sid, slot_id: "terminals" }, {})).slot.status, "completed");
});

test("a passive child read keeps disk history unlocked and accepted input survives a delayed echo", async t => {
  const { a, rpc, start } = await setup(t);
  await start();
  rpc.push("item/completed", { ...turn, item: { id: "activity", type: "subAgentActivity", agentThreadId: "child" } });
  const q = { ...sid, slot_id: "subagent:child" };
  const idle = { thread: { turns: [] } };
  rpc.willRespond("thread/read", idle);
  await a.getSlot(q, {});
  assert.ok(!rpc.calls.some(c => c.method === "thread/resume"));
  rpc.willRespond("thread/read", idle);
  rpc.willRespond("thread/resume", idle);
  rpc.willRespond("turn/start", { turn: { id: "ct" } });
  const sent = await a.send({ ...q, client_msg_id: "child-client", parts }, {});
  assert.ok(sent.outcome === "started");
  const initial = a.engine.getTurn("parent", "ct", q.slot_id)!;
  assert.equal(initial.items[0]!.id, sent.item_id);
  const p = {threadId:"child", turnId:"ct"};
  rpc.push("item/started", { ...p, item: { id: "remote-user", type: "userMessage", clientId: "child-client", content: parts } });
  for (const delta of ["he", "llo"]) rpc.push("item/agentMessage/delta", { ...p, itemId: "reply", delta });
  assert.match(JSON.stringify(a.engine.getTurn("parent", "ct", q.slot_id)), /hello/);
  rpc.push("turn/completed", { ...p, turn: { id: "ct", status: "completed", items: [] } });
  const reads = rpc.calls.filter(c => c.method === "thread/read").length;
  const end = await a.getSlot(q, {});
  assert.ok(end.kind === "timeline");
  assert.equal(rpc.calls.filter(c => c.method === "thread/read").length, reads);
  const items = end.turns[0]!.items;
  assert.deepEqual(items.map(it => it.type), ["user", "message"]);
  assert.equal(items[0]?.id, sent.item_id);
  assert.equal(items[0]?.stable_id, "remote-user");
  assert.equal(end.turns[0]?.seq, initial.seq);
  assert.equal(items[0]?.seq, initial.items[0]?.seq);
});

test("only the client claiming a queued input may steer it, preserving native attachments", async t => {
  const { a, rpc, start, snapshot } = await setup(t);
  await start();
  const input = [{ type: "skill", name: "sample", path: "/sample" }, ...parts, { type: "localImage", path: "/file.png" }];
  const entry = { id: "external", input, clientUserMessageId: "ext" };
  rpc.willRespond("thread/queue/list", { data: [entry] });
  rpc.push("thread/queue/changed", turn);
  await tick();
  const promote = () => a.promoteQueued({ ...sid, queue_id: entry.id, mode: "steer" }, {});
  rpc.willRespond("thread/queue/delete", { deleted: false });
  await assert.rejects(promote(), /already taken/);
  assert.equal(rpc.calls.filter(c => c.method === "turn/steer").length, 0);
  rpc.willRespond("thread/queue/delete", { deleted: true });
  rpc.willRespond("turn/steer", {});
  await promote();
  assert.equal(snapshot().queued.length, 0);
  assert.deepEqual((rpc.calls.at(-1)?.params as any).input, input);
});

test("a queue change racing the add response cannot supersede its refresh", async t => {
  const { a, rpc, start, snapshot } = await setup(t);
  await start();
  const entry = { id: "queued", input: parts, clientUserMessageId: "q" };
  let finish!: (value: unknown) => void;
  rpc.willRespond("thread/queue/list", new Promise(resolve => { finish = resolve; }));
  rpc.push("thread/queue/changed", turn);
  await tick();
  rpc.willRespond("thread/queue/list", { data: [] });
  rpc.willRespond("thread/queue/add", { queuedSubmission: entry });
  rpc.willRespond("thread/queue/list", { data: [entry] });
  const pending = a.send({ ...sid, parts, client_msg_id: "q", delivery: "queue" }, {});
  await tick();
  assert.equal(rpc.calls.filter(c => c.method === "thread/queue/list").length, 1);
  finish({ data: [] });
  await pending;
  assert.deepEqual(snapshot().queued.map(it => it.id), ["queued"]);
});

test("unsupported review and terminal methods disable their own entries independently", async t => {
  const { a, rpc } = await setup(t);
  rpc.willReject("review/start", "method not found");
  await assert.rejects(a.runCommand({ ...sid, command_id: "review" }, {}), /Review unavailable/);
  assert.ok(!(await a.getCommands(sid, {})).commands.some(c => c.id === "review"));
  rpc.willReject("thread/backgroundTerminals/list", "method not found");
  await assert.rejects(a.runSessionAction({ ...sid, action_id: "terminals" }, {}), /terminals unavailable/);
  await assert.rejects(a.runSessionAction({ ...sid, action_id: "terminals" }, {}), /Unknown terminal/);
});

test("Plan uses the selected catalog default and Default works without a model", async t => {
  const { a, rpc, start } = await setup(t);
  const state = a["states"].get("parent")!;
  state.model = undefined;
  await a.setSelections({ ...sid, values: { collaboration: "plan" } }, {});
  await assert.rejects(start(), /Select a model/);
  a["catalog"]!.models.push({ id: "fallback", displayName: "Fallback", description: "", efforts: [], defaultEffort: "medium" });
  await start();
  const sent = rpc.calls.find(call => call.method === "turn/start")!.params as any;
  assert.equal(sent.collaborationMode.settings.model, "fallback");
  rpc.push("turn/completed", { ...turn, turn: { id: "turn", status: "completed" } });
  a["catalog"]!.models.length = 0;
  await a.setSelections({ ...sid, values: { collaboration: "default" } }, {});
  rpc.willRespond("turn/start", { turn: { id: "second" } });
  await a.send({ ...sid, parts, client_msg_id: "second" }, {});
  assert.equal((rpc.calls.at(-1)?.params as any).collaborationMode, undefined);
});

test("an unmaterialized thread queues locally and starts without an empty native id", async t => {
  const { a, rpc } = await setup(t);
  const state = a["states"].get("parent")!;
  Object.assign(state, { exists: false, resumed: false, threadId: "" });
  rpc.willRespond("thread/start", { thread: { id: "new-thread" } });
  const result = await a.send({ ...sid, parts, delivery: "queue", client_msg_id: "first" }, {});
  assert.equal(result.outcome, "queued");
  await tick();
  assert.ok(!rpc.calls.some(c => c.method.startsWith("thread/queue/")));
  assert.equal((rpc.calls.find(c => c.method === "turn/start")?.params as any).threadId, "new-thread");
});

for (const timing of ["completed", "late completion", "unknown delivery"] as const) {
  test("promoting a queued steer handles " + timing, async t => {
    const { a, rpc, start, snapshot } = await setup(t);
    await start();
    const input = [...parts, { type: "localImage", path: "/test.png" }];
    const entry = { id: "q", clientUserMessageId: "original", input };
    rpc.willRespond("thread/queue/list", { data: [entry] });
    rpc.push("thread/queue/changed", turn);
    await tick();
    rpc.willRespond("thread/queue/delete", { deleted: true });
    let reject!: (e: Error) => void;
    rpc.willRespond("turn/steer", new Promise((_, fail) => { reject = fail; }));
    const pending = a.promoteQueued({ ...sid, queue_id: "q", mode: "steer" }, {});
    await tick();
    assert.equal(rpc.calls.at(-1)?.method, "turn/steer");
    if (timing === "completed") {
      rpc.push("turn/completed", { ...turn, turn: { id: "turn", status: "completed" } });
      rpc.willRespond("turn/start", { turn: { id: "next" } });
    } else if (timing === "late completion") {
      const restored = { ...entry, id: "restored" };
      rpc.willRespond("thread/queue/add", { queuedSubmission: restored });
      rpc.willRespond("thread/queue/list", { data: [restored] });
    }
    reject(Error(timing === "unknown delivery" ? "timeout" : "no active turn to steer"));
    if (timing === "unknown delivery") await assert.rejects(pending, /timeout/);
    else {
      const result = await pending;
      assert.equal(result.outcome, timing === "completed" ? "started" : "queued");
      const resubmitted = rpc.calls.slice().reverse().find(c => c.method === "turn/start" || c.method === "thread/queue/add")!.params as any;
      assert.equal(resubmitted.clientUserMessageId, "original");
      assert.deepEqual(resubmitted.input, input);
      if (timing === "late completion") assert.equal(snapshot().queued[0]?.id, "restored");
    }
    assert.equal(rpc.calls.filter(c => c.method === "turn/start").length, timing === "completed" ? 2 : 1);
    assert.equal(rpc.calls.filter(c => c.method === "thread/queue/add").length, timing === "late completion" ? 1 : 0);
  });
}

test("native editing keeps queued ids and moves messages in the current order", async t => {
  const { a, rpc, start } = await setup(t);
  await start();
  const one = { id: "1", input: parts, clientUserMessageId: "q1" };
  const two = { ...one, id: "2", clientUserMessageId: "q2" };
  const edited = { ...one, input: [{ type: "text", text: "updated", text_elements: [] }] };
  rpc.willRespond("thread/queue/list", { data: [one, two] });
  rpc.push("thread/queue/changed", turn);
  await tick();
  rpc.willRespond("thread/queue/update", { queuedSubmission: edited });
  rpc.willRespond("thread/queue/list", { data: [edited, two] });
  await a.runSessionAction({ ...sid, action_id: "queue:edit:1", input: "updated" }, {});
  rpc.willRespond("thread/queue/reorder", {});
  rpc.willRespond("thread/queue/list", { data: [two, edited] });
  await a.runSessionAction({ ...sid, action_id: "queue:up:2" }, {});
  assert.deepEqual(rpc.calls.find(c => c.method === "thread/queue/reorder")?.params, { threadId: "parent", queuedSubmissionIds: ["2","1"] });
  assert.deepEqual(a.engine.getQueued("parent").map(q => q.client_msg_id), ["q2", "q1"]);
  rpc.willReject("thread/queue/update", new CodexRpcError({ code: -32601, message: "Method not found" }));
  await assert.rejects(a.runSessionAction({ ...sid, action_id: "queue:edit:1", input: "retry" }, {}), /cannot modify/);
  const actions = a.engine.getSession("parent").actions ?? [];
  assert.ok(actions.every(action => !action.id.startsWith("queue:edit:")));
  assert.ok(actions.some(action => action.id === "queue:up:1"));
});

test("external thread/started discovers a top-level thread without taking its lock", async t => {
  const { a, rpc } = await setup(t);
  rpc.push("thread/started", { thread: { id: "external", cwd: process.cwd(), name: "Desktop" } });
  rpc.push("thread/started", { thread: { id: "other-child", source: { subAgent: { thread_spawn: { parent_thread_id: "external" } } } } });
  await tick();
  assert.equal(a.engine.getSession("external").title, "Desktop");
  assert.ok(!a.engine.hasSession("other-child"));
  assert.ok(!rpc.calls.some(c => c.method === "thread/resume"));
});

test("late terminal items update in place and missing turn IDs never create a turn", async t => {
  const { a, start, rpc, snapshot } = await setup(t);
  await start();
  const item = { type: "commandExecution", id: "cmd", command: "ls", status: "inProgress" };
  rpc.push("item/started", { ...turn, item });
  rpc.push("turn/completed", { ...turn, turn: { id: "turn", status: "interrupted" } });
  rpc.push("item/completed", { ...turn, item: { ...item, status: "declined", aggregatedOutput: "skipped" } });
  for (const turnId of ["turn", undefined, null, "", "undefined", "  "]) {
    const p = { threadId: "parent", turnId };
    rpc.push("item/completed", { ...p, item: { type: "agentMessage", id: "extra", text: "late" } });
    rpc.push("item/agentMessage/delta", { ...p, itemId: "late", delta: "late" });
    rpc.push("turn/plan/updated", { ...p, plan: [] });
    rpc.push("turn/started", { ...p, turn: { id: turnId } });
  }
  const snap = snapshot();
  assert.equal(snap.session.status, "idle");
  assert.deepEqual(snap.turns.map(row => [row.id, row.status, row.items.map(i => i.id)]),
    [["turn", "interrupted", [snap.turns[0]!.items[0]!.id, "cmd"]]]);
  assert.match(JSON.stringify(snap.turns[0]?.items[1]), /skipped/);
  assert.ok(!snap.slots.some(s => s.id === "plan_turn"));
  rpc.willRespond("turn/start", { turn: { id: "next" } });
  await a.send({ ...sid, parts, client_msg_id: "next" }, {});
  rpc.push("turn/completed", { ...turn, turn: { id: "turn", status: "interrupted" } });
  rpc.push("item/agentMessage/delta", { ...turn, itemId: "old", delta: "late" });
  assert.equal(snapshot().turns.at(-1)?.status, "running");
  assert.ok(!rpc.calls.some(c => c.method === "turn/steer"));
});

for (const state of ["idle", "notLoaded"]) test("inactive thread clears stranded turn on " + state, async t => {
  const { start, rpc, snapshot } = await setup(t);
  await start();
  rpc.push("thread/status/changed", { ...sid, threadId: "parent", status: { type: state } });
  assert.equal(snapshot().session.status, "idle");
  assert.notEqual(snapshot().turns[0]?.status, "running");
  rpc.push("turn/completed", { threadId: "parent", turn: { id: "turn", status: "interrupted" } });
  assert.equal(snapshot().turns[0]?.status, "interrupted");
});

for (const delivery of ["auto", "steer"] as const) test("stale steer recovers for " + delivery, async t => {
  const { a, start, rpc, snapshot } = await setup(t);
  await start();
  rpc.willReject("turn/steer", new CodexRpcError({ code: -32602, message: "no active turn to steer" }));
  rpc.willRespond("turn/start", { turn: { id: "next" } });
  const input = { ...sid, parts, client_msg_id: "retry", delivery };
  if (delivery === "steer") {
    await assert.rejects(a.send(input, {}), { code: "invalid_argument", message: "Cannot steer: no active turn" });
    assert.equal(snapshot().session.status, "idle");
    assert.equal(rpc.calls.filter(c => c.method === "turn/start").length, 1);
    await a.send({ ...input, delivery: "auto", client_msg_id: "fresh" }, {});
  } else {
    const result = await a.send(input, {});
    assert.equal(result.outcome, "started");
    assert.deepEqual(await a.send(input, {}), result);
  }
  assert.equal(rpc.calls.filter(c => c.method === "turn/start").length, 2);
  assert.equal(snapshot().turns.at(-1)?.id, "next");
  assert.notEqual(snapshot().turns[0]?.status, "running");
});

test("unknown steer delivery never starts another turn", async t => {
  const { a, start, rpc, snapshot } = await setup(t);
  await start();
  rpc.willReject("turn/steer", "connection timed out");
  await assert.rejects(a.send({ ...sid, parts, client_msg_id: "timeout" }, {}), /timed out/);
  assert.equal(snapshot().session.status, "running");
  assert.equal(rpc.calls.filter(c => c.method === "turn/start").length, 1);
});

test("child stale steer and idle notification release only that child", async t => {
  const { a, rpc, start, snapshot } = await setup(t);
  await start();
  rpc.push("item/started", { ...turn, item: { id: "spawn", type: "collabAgentToolCall", receiverThreadIds: ["child"] } });
  const target = { ...sid, slot_id: "subagent:child" };
  const record = { thread: { turns: [{ id: "ct", status: "inProgress", items: [] }] } };
  rpc.willRespond("thread/read", record);
  rpc.willRespond("thread/resume", record);
  await a.getSlot(target, {});
  rpc.willReject("turn/steer", new CodexRpcError({ code: -32602, message: "turn not found" }));
  rpc.willRespond("turn/start", { turn: { id: "ct2" } });
  assert.equal((await a.send({ ...target, parts, client_msg_id: "child1" }, {})).outcome, "started");
  rpc.push("thread/status/changed", { threadId: "child", status: { type: "idle" } });
  const child = await a.getSlot(target, {});
  assert.ok(child.kind === "timeline" && child.turns.every(row => row.status !== "running"));
  assert.equal(child.slot.capabilities?.send?.available, true);
  assert.equal(snapshot().session.status, "running");
});

test("explicit child steer refuses a stale target, clears its approval and never resends", async t => {
  const { a, start, rpc, snapshot } = await setup(t);
  await start();
  rpc.push("item/started", { ...turn, item: { id: "spawn", type: "collabAgentToolCall", receiverThreadIds: ["child"] } });
  const target = { ...sid, slot_id: "subagent:child" };
  const record = { thread: { turns: [{ id: "ct", status: "inProgress", items: [] }] } };
  rpc.willRespond("thread/read", record);
  rpc.willRespond("thread/resume", record);
  await a.getSlot(target, {});
  const approval = rpc.serverRequest("item/commandExecution/requestApproval", { threadId: "child", turnId: "ct" });
  assert.equal(snapshot().interactions.length, 1);
  rpc.willReject("turn/steer", new CodexRpcError({ code: -32602, message: "no active turn" }));
  await assert.rejects(a.send({ ...target, delivery: "steer", client_msg_id: "child2", parts }, {}),
    { code: "invalid_argument", message: "Cannot steer: no active turn" });
  await approval.catch(() => undefined);
  assert.equal(snapshot().interactions.length, 0);
  assert.equal(rpc.calls.filter(c => c.method === "turn/start").length, 1);
  assert.equal((await a.getSlot(target, {})).slot.capabilities?.send?.available, true);
});
