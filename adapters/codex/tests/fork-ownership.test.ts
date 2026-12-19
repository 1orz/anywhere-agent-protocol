import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CodexAdapter } from "../src/adapter.js";
import { FakeRpc } from "./fake-rpc.js";

const ask = (id: string) => ({ id, type: "agentMessage", text: id, questions: [{ title: id }] });
const spawn = (parent: string, child: string) => ({
  id: "spawn-" + child, type: "collabAgentToolCall", tool: "spawnAgent",
  senderThreadId: parent, receiverThreadIds: [child], status: "completed",
});
const original = { id: "first", status: "completed", items: [spawn("A", "C"), ask("old")] };
const local = { id: "second", status: "completed", items: [spawn("B", "D"), ask("new")] };
const thread = (id: string) => id === "A" ? { id, turns: [original] } :
  { id, forkedFromId: "A", turns: [original, local] };

async function setup(t: TestContext, forkParent?: (id: string) => string | undefined) {
  const rpc = new FakeRpc();
  rpc.willRespond("initialize", {});
  rpc.willRespond("model/list", { data: [] });
  rpc.willRespond("permissionProfile/list", { data: [] });
  const adapter = await CodexAdapter.connect({ rpc, forkParent });
  t.after(() => adapter.close());
  rpc.willRespond("thread/list", { data: [{ id: "A" }, { id: "B" }] });
  async function open(id: string) {
    rpc.willRespond("thread/read", { thread: thread(id) });
    if (id === "B") rpc.willRespond("thread/read", { thread: thread("A") });
    return adapter.getSnapshot({ session_id: id }, {});
  }
  return { rpc, adapter, open };
}

for (const order of ["BA", "AB"]) {
  test("forked history does not transfer child requests or unfinished questions, order " + order, async t => {
    const { rpc, adapter, open } = await setup(t);
    for (const id of order) {
      const snap = await open(id);
      assert.deepEqual(snap.turns.map(turn => turn.id), id === "A" ? ["first"] : ["first", "second"]);
      assert.deepEqual(snap.interactions.map(i => i.title), [id === "A" ? "old" : "new"]);
      assert.deepEqual(snap.slots.filter(s => s.role === "subagent").map(s => s.id),
        [id === "A" ? "subagent:C" : "subagent:D"]);
    }
    for (const [child, owner, other] of [["C","A","B"],["D","B","A"]] as const) {
      const approval = rpc.serverRequest("item/commandExecution/requestApproval", { threadId: child });
      const input = rpc.serverRequest("item/tool/requestUserInput", {
        threadId: child, isBlocking: false, questions: [{ id: "q", question: "Which?" }],
      });
      const pending = adapter.engine.getInteractions(owner).filter(i => i.slot_id === "subagent:" + child);
      assert.deepEqual(pending.map(i => i.blocking), [true, false]);
      for (const i of pending) {
        const args = { interaction_id: i.id, action_id: i.blocking ? "deny" : "submit", input: { q: "blue" } };
        await assert.rejects(adapter.interact({ ...args, session_id: other }, {}), { code: "invalid_argument" });
        await adapter.interact({ ...args, session_id: owner }, {});
      }
      assert.deepEqual(await approval, { decision: "decline" });
      assert.deepEqual(await input, { answers: { q: { answers: ["blue"] } } });
    }
  });
}

test("old servers can recover lineage from the host, including an earlier dismissal", async t => {
  const { adapter, open, rpc } = await setup(t, id => id === "B" ? "A" : undefined);
  const a = await open("A");
  await adapter.interact({ session_id: "A", interaction_id: a.interactions[0]!.id, action_id: "decline" }, {});
  rpc.willRespond("thread/read", { thread: { id: "B", turns: [original, local] } });
  rpc.willRespond("thread/read", { thread: thread("A") });
  const b = await adapter.getSnapshot({ session_id: "B" }, {});
  assert.deepEqual(b.interactions.map(i => i.title), ["new"]);
  assert.deepEqual(adapter.engine.getInteractions("A"), []);
});

test("missing source keeps the transcript readable and clearly newer questions actionable", async t => {
  const { adapter, rpc } = await setup(t);
  rpc.willRespond("thread/read", { thread: { id: "B", forkedFromId: "A", createdAt: 30,
    turns: [original, { ...local, startedAt: 31 }] } });
  rpc.willReject("thread/read", "source missing");
  const b = await adapter.getSnapshot({ session_id: "B" }, {});
  assert.equal(b.turns.length, 2);
  assert.deepEqual(b.interactions.map(i => i.title), ["new"]);
  assert.deepEqual(b.slots.map(s => s.id), ["subagent:D"]);
});

test("history referencing a different sender or waiting on another thread cannot claim it", async t => {
  const { adapter, rpc } = await setup(t);
  const wait = { ...spawn("B", "C"), id: "wait", tool: "wait" };
  rpc.willRespond("thread/read", { thread: { id: "B", turns: [{ ...original, items: [wait, spawn("A", "C")] }] } });
  const b = await adapter.getSnapshot({ session_id: "B" }, {});
  assert.deepEqual(b.slots, []);
  const response = await rpc.serverRequest("item/commandExecution/requestApproval", { threadId: "C" });
  assert.deepEqual(response, { decision: "cancel" });
  assert.deepEqual(adapter.engine.getInteractions("B"), []);
});

test("native ownership supersedes a stale association and retires both pending RPCs", async t => {
  const { adapter, rpc, open } = await setup(t);
  await open("A");
  const approval = rpc.serverRequest("item/commandExecution/requestApproval", { threadId: "C" });
  const input = rpc.serverRequest("item/tool/requestUserInput", { threadId: "C", isBlocking: false });
  const stale = adapter.engine.getInteractions("A").find(i => i.blocking)!;
  rpc.push("thread/started", { thread: { id: "C", parentThreadId: "other" } });
  assert.deepEqual(await approval, { decision: "cancel" });
  assert.deepEqual(await input, { answers: {} });
  await assert.rejects(adapter.interact({ session_id: "A", interaction_id: stale.id, action_id: "allow" }, {}));
  assert.equal(adapter.engine.getInteractions("A").some(i => i.slot_id === "subagent:C"), false);
});

test("a direct fork records its origin even if the server omits fork metadata", async t => {
  const { adapter, rpc } = await setup(t);
  rpc.willRespond("thread/start", { thread: { id: "A" } });
  await adapter.createSession({ cwd: "/test" }, {});
  rpc.willRespond("thread/fork", { thread: { id: "fork" } });
  rpc.willRespond("thread/name/set", {});
  await adapter.forkSession({ session_id: "A" }, {});
  rpc.willRespond("thread/read", { thread: { id: "fork", turns: [original] } });
  rpc.willRespond("thread/read", { thread: thread("A") });
  const snap = await adapter.getSnapshot({ session_id: "fork" }, {});
  assert.deepEqual(snap.interactions, []);
  assert.deepEqual(snap.slots, []);
  assert.equal(snap.turns.length, 1);
});

test("a legacy reference alone cannot authorize a reply, native source confirms the actual owner", async t => {
  const { adapter, rpc } = await setup(t);
  rpc.willRespond("thread/read", { thread: { id: "A", turns: [{ ...original, items: [
    { type: "collabAgentToolCall", id: "item", receiverThreadIds: ["C"] },
  ] }] } });
  await adapter.getSnapshot({ session_id: "A" }, {});
  const method = "item/commandExecution/requestApproval";
  assert.deepEqual(await rpc.serverRequest(method, { threadId: "C" }), { decision: "cancel" });
  rpc.push("thread/started", { thread: { id: "C", source: { subAgent: { thread_spawn: { parent_thread_id: "A" } } } } });
  const approval = rpc.serverRequest(method, { threadId: "C" });
  const [i] = adapter.engine.getInteractions("A");
  await adapter.interact({ session_id: "A", interaction_id: i!.id, action_id: "deny" }, {});
  assert.deepEqual(await approval, { decision: "decline" });
});
