import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { DesktopRouter } from "../src/desktop.js";
import { CodexAdapter } from "../src/adapter.js";
import { FakeRpc } from "./fake-rpc.js";

const thread = { threadId: "first" };
const conflict = "thread first already has an active writer";
function setup(online = true, idleMs = 0) {
  const desktop = new FakeRpc();
  const managed = new FakeRpc();
  for (const rpc of [desktop, managed]) rpc.willRespond("initialize", {});
  const env = { online, busy: false };
  const lost: string[] = [];
  const rpc = new DesktopRouter({
    desktop: () => env.online ? desktop : undefined, managed: () => managed,
  }, {
    busy: () => env.busy, lost: id => lost.push(id),
    locked: err => err instanceof Error && err.message === conflict,
  }, idleMs);
  return { rpc, desktop, managed, env, lost };
}

test("desktop arrival routes new threads but leaves managed actions on the owner", async () => {
  const { rpc, desktop, managed, env } = setup(false);
  await rpc.request("initialize", {});
  managed.willRespond("thread/start", { thread: { id: "first" } });
  await rpc.request("thread/start");
  env.online = true;
  desktop.willRespond("thread/start", { thread: { id: "second" } });
  await rpc.request("thread/start");
  managed.willRespond("turn/interrupt", {});
  await rpc.request("turn/interrupt", thread);
  const events: string[] = [];
  rpc.onNotification(method => events.push(method));
  desktop.push("stale", thread);
  managed.push("owner", thread);
  assert.deepEqual(events, ["owner"]);
  assert.deepEqual(desktop.calls.map(x => x.method), ["initialize", "thread/start"]);
  rpc.close();
});

test("only a writer conflict on resume permits cross-server retry, never replay a send", async () => {
  const { rpc, desktop, managed } = setup();
  await rpc.request("initialize", {});
  desktop.willReject("thread/resume", "permission denied");
  await assert.rejects(rpc.request("thread/resume", thread), /permission denied/);
  assert.equal(managed.calls.length, 0);
  desktop.willReject("thread/resume", conflict);
  managed.willRespond("thread/resume", { thread: { id: "first" } });
  await rpc.request("thread/resume", thread);
  managed.willReject("turn/start", "request timeout");
  await assert.rejects(rpc.request("turn/start", thread), /timeout/);
  assert.equal(desktop.calls.some(x => x.method.startsWith("turn/")), false);
  rpc.close();
});

test("third-party locks preserve read access", async () => {
  const { rpc, desktop, managed } = setup();
  await rpc.request("initialize", {});
  for (const source of [desktop, managed]) source.willReject("thread/resume", conflict);
  await assert.rejects(rpc.request("thread/resume", thread), /active writer/);
  desktop.willRespond("thread/read", { history: true });
  assert.deepEqual(await rpc.request("thread/read", thread), { history: true });
  rpc.close();
});

test("idle release respects pending work and does not tear down desktop", async () => {
  const { rpc, desktop, managed, env, lost } = setup(false, 20);
  await rpc.request("initialize", {});
  env.busy = true;
  managed.willRespond("thread/resume", { thread: { id: "first" } });
  await rpc.request("thread/resume", thread);
  env.online = true;
  await delay(50);
  assert.equal(managed.isClosed, false);
  env.busy = false;
  await delay(60);
  assert.equal(managed.isClosed, true);
  assert.deepEqual(lost, ["first"]);
  desktop.willRespond("thread/resume", { thread: { id: "first" } });
  await rpc.request("thread/resume", thread);
  assert.equal(desktop.isClosed, false);
  rpc.close();
});

test("watching a loaded desktop thread attaches to the active turn, disk history stays passive", async () => {
  const { rpc, desktop } = setup();
  desktop.willRespond("model/list", { data: [] });
  desktop.willRespond("permissionProfile/list", { data: [] });
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    for (const id of ["disk", "first"]) {
      const record = { id, cwd: process.cwd(), turns: [], status: { type: "notLoaded" } };
      desktop.willRespond("thread/list", { data: [record] });
      desktop.willRespond("thread/read", { thread: record });
      desktop.willRespond("thread/loaded/list", { data: ["first"] });
      if (id === "first") desktop.willRespond("thread/resume", {
        thread: { ...record, status: { type: "active", activeFlags: [] }, turns: [{ id: "t", status: "inProgress", items: [] }] },
      });
      const snap = await adapter.getSnapshot({ session_id: id }, {});
      assert.equal(snap.session.status, id === "first" ? "running" : "idle");
    }
    assert.equal(desktop.calls.filter(c => c.method === "thread/resume").length, 1);
    desktop.push("item/started", { threadId: "first", turnId: "t",
      item: { id: "from-desktop", type: "userMessage", content: [{ type: "text", text: "desktop question" }] } });
    const current = await adapter.getSnapshot({ session_id: "first" }, {});
    assert.equal(current.turns.at(-1)?.items.at(-1)?.type, "user");
    desktop.willRespond("turn/interrupt", {});
    const interrupt = adapter.interrupt({ session_id: "first" }, {});
    setImmediate(() => desktop.push("turn/completed", { threadId: "first", turn: { id: "t", status: "interrupted" } }));
    await interrupt;
    assert.deepEqual(desktop.calls.at(-1)?.params, { threadId: "first", turnId: "t" });
  } finally { await adapter.close(); }
});

const sid = { session_id: "first" };
const record = { id: "first", cwd: process.cwd(), turns: [], status: { type: "notLoaded" } };
const turn = { ...thread, turnId: "t" };
const pushDelta = (rpc: FakeRpc, delta: string) => rpc.push("item/agentMessage/delta", { ...turn, itemId: "reply", delta });

function prepareFollow(rpc: FakeRpc, prefix = "Hel") {
  rpc.willRespond("initialize", {});
  rpc.willRespond("model/list", { data: [] });
  rpc.willRespond("permissionProfile/list", { data: [] });
  rpc.willRespond("thread/list", { data: [record] });
  rpc.willRespond("thread/read", { thread: record });
  rpc.willRespond("thread/loaded/list", { data: ["first"] });
  rpc.willRespond("thread/resume", { thread: { ...record, status: { type: "active", activeFlags: [] }, turns: [
    { id: "history", status: "completed", items: [{ type: "userMessage", id: "img", content: [{ type: "localImage", path: "/a.png" }] }] },
    { id: "t", status: "inProgress", items: [{ type: "agentMessage", id: "reply", text: prefix }] },
  ] } });
}

test("resume buffers early deltas and restores history before parallel observers see the active turn", async () => {
  const { rpc, desktop } = setup();
  prepareFollow(desktop);
  const request = desktop.request.bind(desktop);
  desktop.request = async <T>(method: string, params?: unknown) => {
    if (method === "thread/resume") pushDelta(desktop, "lo");
    return request<T>(method, params);
  };
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    await assert.rejects(desktop.serverRequest("item/commandExecution/requestApproval", thread), /another Codex/);
    const snaps = await Promise.all([adapter.getSnapshot(sid, {}), adapter.getSnapshot(sid, {})]);
    for (const snap of snaps) {
      assert.equal(snap.session.status, "running");
      assert.equal(snap.turns.length, 2);
      assert.match(JSON.stringify(snap.turns[0]), /a\.png/);
      assert.match(JSON.stringify(snap.turns[1]), /Hello/);
    }
    assert.equal(desktop.calls.filter(c => c.method === "thread/resume").length, 1);
    desktop.push("turn/plan/updated", { ...turn, plan: [{ step: "Read", status: "completed" }, { step: "Write", status: "inProgress" }] });
    assert.equal((await adapter.getSlots(sid, {})).slots[0]?.summary, "1/2");
    desktop.willRespond("turn/interrupt", {});
    const interrupt = adapter.interrupt(sid, {});
    setImmediate(() => desktop.push("turn/completed", { ...thread, turn: { id: "t", status: "interrupted" } }));
    await interrupt;
    assert.equal((await adapter.getSlots(sid, {})).slots[0]?.status, "cancelled");
  } finally { await adapter.close(); }
});

test("loss ends the old turn without draining the queue and reconnect starts from the host prefix", async () => {
  let desktop = new FakeRpc();
  const rpc = new DesktopRouter({ desktop: () => desktop, managed: () => undefined },
    { busy: () => false, locked: () => false });
  prepareFollow(desktop);
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    await adapter.getSnapshot(sid, {});
    pushDelta(desktop, "lo");
    desktop.push("item/started", { ...turn, item: { id: "cmd", type: "commandExecution", command: "ls" } });
    desktop.push("item/commandExecution/outputDelta", { ...turn, itemId: "cmd", delta: "old" });
    await adapter.send({ ...sid, delivery: "queue", client_msg_id: "q", parts: [{ type: "text", text: "later" }] }, {});
    desktop.crash();
    assert.equal(adapter["engine"].getTurns("first").at(-1)?.status, "error");
    assert.equal(adapter["engine"].getQueued("first").length, 1);
    assert.equal(adapter["texts"].size + adapter["toolOutputs"].size, 0);
    desktop = new FakeRpc();
    prepareFollow(desktop, "Hello again");
    assert.equal((await adapter.getSnapshot(sid, {})).session.status, "running");
    pushDelta(desktop, "!");
    assert.match(JSON.stringify((await adapter.getSnapshot(sid, {})).turns), /Hello again!/);
  } finally { await adapter.close(); }
});

test("clientId suppresses only our start and steer echoes, preserving desktop additions", async () => {
  const { rpc, desktop } = setup();
  prepareFollow(desktop);
  const pushUser = (clientId: string | null, id: string) => desktop.push("item/started", { ...turn,
    item: { id, type: "userMessage", clientId, content: [{ type: "localImage", path: "/extra.png" }] } });
  const request = desktop.request.bind(desktop);
  desktop.request = async <T>(method: string, params?: unknown) => {
    if (method === "turn/steer") pushUser("s", "early");
    return request<T>(method, params);
  };
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    await adapter.getSnapshot(sid, {});
    const parts = [{ type: "text" as const, text: "from AA" }];
    desktop.willRespond("turn/steer", {});
    await adapter.send({ ...sid, client_msg_id: "s", parts }, {});
    pushUser("s", "late");
    const users = async () => (await adapter.getSnapshot(sid, {})).turns.at(-1)!.items.filter(i => i.type === "user");
    assert.equal((await users()).length, 1);
    desktop.push("turn/completed", { ...thread, turn: { id: "t", status: "completed" } });
    desktop.willRespond("turn/start", { turn: { id: "next" } });
    await adapter.send({ ...sid, client_msg_id: "start", parts }, {});
    desktop.push("item/started", { ...thread, turnId: "next", item: { id: "echo", type: "userMessage",
      clientId: "start", content: [{ type: "text", text: "from AA" }] } });
    desktop.push("item/started", { ...thread, turnId: "next", item: { id: "from-desktop", type: "userMessage",
      clientId: null, content: [{ type: "localImage", path: "/extra.png" }] } });
    const messages = await users();
    assert.equal(messages.length, 2);
    assert.equal(messages[1]?.parts[0]?.type, "attachment");
  } finally { await adapter.close(); }
});

test("goal actions follow server capabilities and external changes", async () => {
  const { rpc, desktop } = setup();
  prepareFollow(desktop);
  const goal = { objective: "finish tests", status: "active" };
  desktop.willRespond("thread/goal/get", { goal });
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    const actions = async () => (await adapter.getSnapshot(sid, {})).session.actions;
    assert.equal((await actions()).find(a => a.id === "set_goal")?.initial_value, goal.objective);
    desktop.willRespond("thread/goal/set", { goal: { ...goal, status: "paused" } });
    await adapter.runSessionAction({ ...sid, action_id: "pause_goal" }, {});
    assert.deepEqual(desktop.calls.at(-1)?.params, { ...thread, origin: "user", status: "paused" });
    assert.ok((await actions()).some(a => a.id === "resume_goal"));
    desktop.push("thread/goal/cleared", thread);
    assert.ok(!(await actions()).some(a => a.id === "clear_goal"));
    desktop.willRespond("thread/goal/set", { goal: { ...goal, status: "paused" } });
    await adapter.runSessionAction({ ...sid, action_id: "set_goal", input: goal.objective }, {});
    assert.deepEqual(desktop.calls.at(-1)?.params, { ...thread, origin: "user", status: "paused", objective: goal.objective });
  } finally { await adapter.close(); }
});

test("conversation rewind keeps the target, rejects file mode and checks for newer desktop turns", async () => {
  const { rpc, desktop } = setup();
  prepareFollow(desktop);
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    const original = await adapter.getSnapshot(sid, {});
    desktop.push("turn/completed", { ...thread, turn: { id: "t", status: "completed" } });
    const target = { ...sid, after_turn_id: "history" };
    await assert.rejects(adapter.rewindSession({ ...target, mode: "both" }, {}), /files/);
    const turns = [{ id: "history" }, { id: "t" }];
    desktop.willRespond("thread/read", { thread: { turns: [...turns, { id: "extra" }] } });
    await assert.rejects(adapter.rewindSession(target, {}), /history changed/);
    assert.ok(!desktop.calls.some(c => c.method === "thread/revert"));
    desktop.willRespond("thread/read", { thread: { turns } });
    desktop.willRespond("thread/revert", { thread: { turns: [] } });
    const result = await adapter.rewindSession(target, {});
    assert.deepEqual(desktop.calls.at(-1)?.params, { ...thread, beforeTurnId: "t" });
    assert.notEqual(result.epoch, original.epoch);
    assert.deepEqual((await adapter.getSnapshot(sid, {})).turns.map(t => t.id), ["history"]);
  } finally { await adapter.close(); }
});

test("managed idle release waits for the child and its approvals even when the parent is idle", async t => {
  const managed = new FakeRpc();
  let adapter: CodexAdapter;
  const router = new DesktopRouter({ desktop: () => undefined, managed: () => managed },
    { busy: id => adapter["threadBusy"](id), locked: () => false }, 20);
  managed.willRespond("initialize", {});
  managed.willRespond("model/list", { data: [] });
  managed.willRespond("permissionProfile/list", { data: [] });
  managed.willRespond("thread/start", { thread: { id: "first" } });
  managed.willRespond("turn/start", { turn: { id: "t" } });
  adapter = await CodexAdapter.connect({ rpc: router });
  t.after(() => adapter.close());
  await adapter.createSession({}, {});
  await adapter.send({ ...sid, parts: [{ type: "text", text: "spawn" }], client_msg_id: "spawn" }, {});
  managed.push("item/started", { ...thread, turnId: "t", item: {
    id: "spawn", type: "collabAgentToolCall", receiverThreadIds: ["child"],
  } });
  const active = { thread: { turns: [{ id: "ct", status: "inProgress", items: [] }] } };
  managed.willRespond("thread/read", active);
  managed.willRespond("thread/resume", active);
  await adapter.getSlot({ ...sid, slot_id: "subagent:child" }, {});
  managed.push("turn/completed", { ...thread, turn: { id: "t", status: "completed" } });
  await delay(65);
  assert.equal(managed.isClosed, false);
  const approval = managed.serverRequest("item/commandExecution/requestApproval", { threadId: "child", turnId: "ct" });
  assert.ok(adapter["threadBusy"]("child"));
  managed.willRespond("thread/read", { thread: { turns: [{ id: "ct", status: "completed", items: [] }] } });
  managed.push("turn/completed", { turn: { threadId: "child", id: "ct", status: "completed" } });
  assert.equal(adapter.engine.getInteractions("first").length, 0);
  await approval;
  for (let i = 0; i < 50 && !managed.isClosed; i++) await delay(10);
  assert.equal(adapter.engine.getSlotSnapshot("first", "subagent:child").slot.status, "completed");
  assert.equal(managed.isClosed, true);
});

for (const type of ["idle", "notLoaded"]) test("resume does not revive stale inProgress on " + type, async () => {
  const { rpc, desktop } = setup();
  desktop.willRespond("model/list", { data: [] });
  desktop.willRespond("permissionProfile/list", { data: [] });
  desktop.willRespond("thread/list", { data: [record] });
  desktop.willRespond("thread/read", { thread: record });
  desktop.willRespond("thread/loaded/list", { data: ["first"] });
  desktop.willRespond("thread/resume", { thread: { ...record, status: { type },
    turns: [{ id: "stale", status: "inProgress", items: [{ type: "agentMessage", id: "msg", text: "retained" }] }] } });
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    const snap = await adapter.getSnapshot(sid, {});
    assert.equal(snap.session.status, "idle");
    assert.notEqual(snap.turns.at(-1)?.status, "running");
    assert.match(JSON.stringify(snap.turns), /retained/);
  } finally { await adapter.close(); }
});
