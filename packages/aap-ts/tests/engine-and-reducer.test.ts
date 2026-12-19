import assert from "node:assert/strict";
import test from "node:test";

import {
  AapError,
  AapSessionEngine,
  applySlotsWatchEvent,
  applyWatchEvent,
  cap,
  createClientSessionView,
  mergeTimelineSlice,
  resolveItemRenderKey,
  type SendResult,
  type Session,
  type SlotSummary,
} from "../src/index.js";

function sampleSession(id = "s1"): Session {
  const now = "2026-12-01T10:00:00Z";
  return {
    id,
    agent: { id: "test-agent", title: "Test Agent" },
    title: "Test Session",
    cwd: "/repo",
    status: "idle",
    created_at: now,
    updated_at: now,
    capabilities: {
      send: cap(true, true),
      steer: cap(false),
      queue: cap(true, false, "session_idle"),
      interrupt: cap(true, false, "no_active_turn"),
      rename: cap(true, true),
      delete: cap(true, true),
      fork: cap(false),
      rewind: cap(true, true),
      set_selections: cap(true, true),
      run_command: cap(false),
      input_image: cap(false),
      input_audio: cap(false),
      input_file: cap(true, true),
    },
    selections: [],
    commands: [],
    actions: [],
  };
}

test("Reducer sorts out-of-order item_upsert by seq and preserves late-bound stable_id + client_msg_id render key", () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession("s1"), { epoch: "ep_1" });
  engine.upsertTurn("s1", {
    id: "t1",
    seq: 10,
    status: "running",
    started_at: "2026-12-01T10:00:01Z",
    items: [],
  });

  const snap = engine.getSnapshot("s1");
  let view = createClientSessionView(snap);

  // Out-of-order arrival: item seq=2 arrives BEFORE item seq=0 and seq=1!
  view = applyWatchEvent(view, {
    type: "item_upsert",
    epoch: "ep_1",
    turn_id: "t1",
    item: { id: "tool_2", seq: 2, type: "tool", title: "Run tests", kind: "execute", status: "completed" },
  })!;
  view = applyWatchEvent(view, {
    type: "item_upsert",
    epoch: "ep_1",
    turn_id: "t1",
    item: {
      id: "usr_0",
      seq: 0,
      type: "user",
      client_msg_id: "cmsg_abc",
      parts: [{ type: "text", text: "Hello" }],
    },
  })!;
  view = applyWatchEvent(view, {
    type: "item_upsert",
    epoch: "ep_1",
    turn_id: "t1",
    item: { id: "thk_1", seq: 1, type: "thinking", text: "Checking..." },
  })!;

  assert.deepEqual(
    view.turns[0]!.items.map((it) => it.id),
    ["usr_0", "thk_1", "tool_2"],
  );
  assert.equal(resolveItemRenderKey(view.turns[0]!.items[0]!), "cmsg:cmsg_abc");

  // Late-bound stable_id attaches without changing item.id or splitting items
  view = applyWatchEvent(view, {
    type: "item_upsert",
    epoch: "ep_1",
    turn_id: "t1",
    item: {
      id: "usr_0",
      stable_id: "native_uuid_999",
      seq: 0,
      type: "user",
      client_msg_id: "cmsg_abc",
      parts: [{ type: "text", text: "Hello" }],
    },
  })!;
  assert.equal(view.turns[0]!.items.length, 3);
  assert.equal(view.turns[0]!.items[0]!.stable_id, "native_uuid_999");
  assert.equal(resolveItemRenderKey(view.turns[0]!.items[0]!), "cmsg:cmsg_abc");
});

test("get_snapshot vs get_timeline strictly enforces turns.length <= max_turns and epoch checks", () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession("s_page"), { epoch: "ep_fixed" });

  // Non-contiguous byte-offset-like turn seqs: 100, 250, 480, 910, 1200
  const seqs = [100, 250, 480, 910, 1200];
  for (const seq of seqs) {
    engine.upsertTurn("s_page", {
      id: `t_${seq}`,
      stable_id: `t_${seq}`,
      seq,
      status: "completed",
      started_at: "2026-12-01T10:00:00Z",
      ended_at: "2026-12-01T10:00:01Z",
      items: [{ id: `u_${seq}`, seq: 0, type: "user", parts: [{ type: "text", text: `Turn ${seq}` }] }],
    });
  }

  const snap = engine.getSnapshot("s_page", 2);
  assert.equal(snap.turns.length, 2);
  assert.deepEqual(snap.turns.map((t) => t.seq), [910, 1200]);
  assert.equal(snap.has_more, true);

  let view = createClientSessionView(snap);
  const page2 = engine.getTimeline({
    session_id: "s_page",
    epoch: "ep_fixed",
    before_turn_seq: 910,
    max_turns: 2,
  });
  assert.ok(page2.turns.length <= 2);
  assert.deepEqual(page2.turns.map((t) => t.seq), [250, 480]);
  assert.equal(page2.has_more, true);

  view = mergeTimelineSlice(view, page2);
  assert.deepEqual(view.turns.map((t) => t.seq), [250, 480, 910, 1200]);

  const page3 = engine.getTimeline({
    session_id: "s_page",
    epoch: "ep_fixed",
    before_turn_seq: 250,
    max_turns: 2,
  });
  assert.ok(page3.turns.length <= 2);
  assert.deepEqual(page3.turns.map((t) => t.seq), [100]);
  assert.equal(page3.has_more, false);

  view = mergeTimelineSlice(view, page3);
  assert.deepEqual(view.turns.map((t) => t.seq), [100, 250, 480, 910, 1200]);
  assert.equal(view.has_more, false);

  assert.throws(
    () =>
      engine.getTimeline({
        session_id: "s_page",
        epoch: "ep_stale",
        before_turn_seq: 910,
        max_turns: 2,
      }),
    (err: unknown) => err instanceof AapError && err.code === "epoch_mismatch",
  );
});

test("Slot interaction bubbling & first-responder atomic closure without revisions", () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession("s_sub"), { epoch: "ep_sub" });
  engine.setSessionStatus("s_sub", "running");

  engine.upsertTimelineSlot("s_sub", {
    id: "worker_1",
    kind: "timeline",
    role: "subagent",
    title: "Explorer Worker",
    status: "running",
    updated_at: "2026-12-01T10:00:00Z",
  });

  engine.putInteraction("s_sub", {
    id: "int_perm_1",
    role: "permission",
    blocking: true,
    title: "Allow `git clean -fd`?",
    slot_id: "worker_1",
    actions: [
      { id: "allow", kind: "button", label: "Allow once", tone: "accent" },
      { id: "deny", kind: "button", label: "Deny", tone: "danger" },
    ],
    created_at: "2026-12-01T10:00:02Z",
  });

  const snapDuring = engine.getSnapshot("s_sub");
  assert.equal(snapDuring.session.status, "waiting_interaction");
  assert.equal(snapDuring.session.pending_interaction_count, 1);
  assert.equal(snapDuring.interactions[0]?.slot_id, "worker_1");
  assert.equal(snapDuring.slots[0]?.status, "waiting_interaction");

  // First responder closes interaction cleanly
  const closed = engine.closeInteraction("s_sub", "int_perm_1");
  assert.equal(closed.id, "int_perm_1");

  // Concurrent second responder receives `interaction_closed`
  assert.throws(
    () => engine.closeInteraction("s_sub", "int_perm_1"),
    (err: unknown) => err instanceof AapError && err.code === "interaction_closed",
  );

  const snapAfter = engine.getSnapshot("s_sub");
  assert.equal(snapAfter.session.status, "running");
  assert.equal(snapAfter.session.pending_interaction_count, 0);
  assert.equal(snapAfter.slots[0]?.status, "running");
});

test("Concurrent sends share one acceptance and later retries return the cached result", async () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession());
  let accept!: (result: SendResult) => void;
  const acceptance = new Promise<SendResult>((resolve) => { accept = resolve; });
  let executions = 0;
  const execute = () => {
    executions++;
    return acceptance;
  };
  const first = engine.deduplicateSend("s1", "same", execute);
  const second = engine.deduplicateSend("s1", "same", execute);
  const expected: SendResult = { outcome: "queued", queue_id: "q1" };
  accept(expected);

  assert.deepEqual(await Promise.all([first, second]), [expected, expected]);
  assert.deepEqual(await engine.deduplicateSend("s1", "same", execute), expected);
  assert.equal(executions, 1);
});

test("Resetting the timeline isolates cached and in-flight sends, even for the same client id", async () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession());
  const old: SendResult = { outcome: "queued", queue_id: "before" };
  const fresh: SendResult = { outcome: "queued", queue_id: "after" };
  await engine.deduplicateSend("s1", "cached", async () => old);
  let resolveOld!: (result: SendResult) => void;
  const pending = engine.deduplicateSend("s1", "pending", () => new Promise(resolve => { resolveOld = resolve; }));
  await Promise.resolve();
  engine.resetTimelineEpoch("s1", []);
  assert.deepEqual(await engine.deduplicateSend("s1", "cached", async () => fresh), fresh);
  let resolveNew!: (result: SendResult) => void;
  const next = engine.deduplicateSend("s1", "pending", () => new Promise(resolve => { resolveNew = resolve; }));
  resolveOld(old);
  assert.deepEqual(await pending, old);
  const retry = engine.deduplicateSend("s1", "pending", async () => assert.fail("lost new pending send"));
  resolveNew(fresh);
  assert.deepEqual(await Promise.all([next, retry]), [fresh, fresh]);
});

test("Rejected concurrent send attempts can be retried", async () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession());
  const error = new AapError("busy", "Try again");
  const first = engine.deduplicateSend("s1", "same", () => Promise.reject(error));
  const second = engine.deduplicateSend("s1", "same", () => Promise.resolve({ outcome: "queued", queue_id: "wrong" }));
  await Promise.all([assert.rejects(first, error), assert.rejects(second, error)]);

  const expected: SendResult = { outcome: "queued", queue_id: "q1" };
  assert.deepEqual(await engine.deduplicateSend("s1", "same", async () => expected), expected);
});

test("The four engine subscriptions close cleanly on pre-aborted and later-aborted signals", async () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession());
  engine.upsertTimelineSlot("s1", {
    id: "slot",
    kind: "timeline",
    role: "subagent",
    title: "Worker",
    status: "running",
    updated_at: "2026-12-01T10:00:00Z",
  });

  const watch = [
    (signal: AbortSignal) => engine.watchAgents(signal),
    (signal: AbortSignal) => engine.watchSessions({}, signal),
    (signal: AbortSignal) => engine.watchSession("s1", 10, signal),
    (signal: AbortSignal) => engine.watchSlots("s1", undefined, signal),
    (signal: AbortSignal) => engine.watchSlot("s1", "slot", 10, signal),
  ];
  for (const subscribe of watch) {
    const closed = subscribe(AbortSignal.abort())[Symbol.asyncIterator]();
    assert.equal((await closed.next()).done, true);

    const abort = new AbortController();
    const live = subscribe(abort.signal)[Symbol.asyncIterator]();
    assert.equal((await live.next()).done, false);
    const pending = live.next();
    abort.abort();
    assert.equal((await pending).done, true);
  }
});

test("getItem, hasItem, in-place upsertItem, and pushSnapshotToWatchers preserve ordering and isolation", async () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession("s_fast"));
  engine.upsertTurn("s_fast", {
    id: "turn_1",
    seq: 1,
    status: "completed",
    started_at: "2026-12-01T10:00:00Z",
    items: [],
  });
  engine.upsertItem("s_fast", "turn_1", { id: "i0", seq: 0, type: "user", parts: [{ type: "text", text: "hi" }] }, { silent: true });
  engine.upsertItem("s_fast", "turn_1", { id: "i2", seq: 2, type: "message", parts: [{ type: "text", text: "b" }] }, { silent: true });
  engine.upsertItem("s_fast", "turn_1", { id: "i1", seq: 1, type: "thinking", text: "t" }, { silent: true });
  engine.upsertItem("s_fast", "turn_1", { id: "i2", seq: 2, type: "message", parts: [{ type: "text", text: "bc" }] }, { silent: true });

  assert.equal(engine.hasItem("s_fast", "turn_1", "i1"), true);
  assert.equal(engine.hasItem("s_fast", "turn_1", "missing"), false);
  const fetched = engine.getItem("s_fast", "turn_1", "i2");
  assert.ok(fetched && fetched.type === "message");
  assert.deepEqual(fetched.parts, [{ type: "text", text: "bc" }]);
  assert.deepEqual(engine.getTurn("s_fast", "turn_1")?.items.map((it) => it.id), ["i0", "i1", "i2"]);

  const ac = new AbortController();
  const iter = engine.watchSession("s_fast", 10, ac.signal)[Symbol.asyncIterator]();
  const initial = await iter.next();
  assert.equal(initial.done, false);
  assert.equal(initial.value.type, "snapshot");

  engine.upsertItem("s_fast", "turn_1", { id: "i3", seq: 3, type: "message", parts: [{ type: "text", text: "silent" }] }, { silent: true });
  engine.pushSnapshotToWatchers("s_fast");
  const pushed = await iter.next();
  assert.equal(pushed.done, false);
  assert.equal(pushed.value.type, "snapshot");
  if (pushed.value.type === "snapshot") {
    assert.equal(pushed.value.snapshot.turns[0]?.items.length, 4);
  }
  ac.abort();
});

test("on-demand projections: summary_only, include_commands=false, slot_kinds, getCommands, getSlots, watchSlots", async () => {
  const engine = new AapSessionEngine();
  const base = sampleSession("s_proj");
  base.selections = [
    { id: "model", kind: "single", role: "model", label: "Model", value: "m1", options: [{ value: "m1", label: "M1" }] },
  ];
  base.commands = [
    { id: "compact", name: "compact", execution: "action", args: { mode: "optional" }, description: "Compact context" },
    { id: "skill-a", name: "skill-a", execution: "turn", description: "Long skill description".repeat(40) },
  ];
  base.actions = [{ id: "archive", label: "Archive", kind: "button" }];
  engine.registerSession(base);

  const now = "2026-12-01T10:00:00Z";
  engine.upsertTimelineSlot("s_proj", {
    id: "sub_1",
    kind: "timeline",
    role: "subagent",
    title: "Worker",
    status: "completed",
    updated_at: now,
  });
  engine.upsertLogSlot(
    "s_proj",
    { id: "task_1", kind: "log", role: "command", title: "task-1", status: "completed", updated_at: now },
    "done",
  );
  engine.upsertDocumentSlot(
    "s_proj",
    { id: "doc_1", kind: "document", role: "artifact", title: "plan.md", status: "ready", updated_at: now },
    "text/markdown",
    "# Plan",
  );

  // 1. summary_only strips commands/selections/actions while keeping full state in engine
  const slimList = engine.listSessions({ summaryOnly: true });
  assert.equal(slimList.length, 1);
  assert.deepEqual(slimList[0]!.commands, []);
  assert.deepEqual(slimList[0]!.selections, []);
  assert.deepEqual(slimList[0]!.actions, []);
  assert.equal(engine.listSessions()[0]!.commands.length, 2);

  // 2. getSnapshot with includeCommands=false + slotKinds=['timeline']
  const slimSnap = engine.getSnapshot("s_proj", 10, { includeCommands: false, slotKinds: ["timeline"] });
  assert.deepEqual(slimSnap.session.commands, []);
  assert.equal(slimSnap.session.capabilities.compact?.supported, true);
  assert.equal(slimSnap.session.capabilities.compact?.available, true);
  assert.equal(slimSnap.session.capabilities.compact_instructions?.available, true);
  assert.deepEqual(slimSnap.slots.map((s) => s.id), ["sub_1"]);

  // Full commands & slots remain available on demand
  assert.equal(engine.getCommands("s_proj").length, 2);
  assert.deepEqual(
    engine.getSlots("s_proj", ["log", "document"]).map((s) => s.id).sort(),
    ["doc_1", "task_1"],
  );

  // 3. watchSession projection filters live slot upserts/deletes and updates derived compact capability
  const watchAc = new AbortController();
  const watchIter = engine
    .watchSession("s_proj", 10, watchAc.signal, { includeCommands: false, slotKinds: ["timeline"] })
    [Symbol.asyncIterator]();
  const initEv = await watchIter.next();
  assert.equal(initEv.done, false);
  assert.equal(initEv.value.type, "snapshot");
  if (initEv.value.type === "snapshot") {
    assert.deepEqual(initEv.value.snapshot.session.commands, []);
    assert.deepEqual(initEv.value.snapshot.slots.map((s) => s.id), ["sub_1"]);
  }

  // Upserting a log slot must NOT emit to a timeline-only session watcher,
  // while watchSlots(['log', 'document']) DOES receive it.
  const slotsAc = new AbortController();
  const slotsIter = engine.watchSlots("s_proj", ["log", "document"], slotsAc.signal)[Symbol.asyncIterator]();
  let sideSlots: SlotSummary[] = [];
  const slotsInit = await slotsIter.next();
  assert.equal(slotsInit.done, false);
  sideSlots = applySlotsWatchEvent(sideSlots, slotsInit.value);
  assert.deepEqual(sideSlots.map((s) => s.id).sort(), ["doc_1", "task_1"]);

  engine.upsertLogSlot(
    "s_proj",
    { id: "task_2", kind: "log", role: "command", title: "task-2", status: "running", updated_at: now },
    "running...",
  );
  const slotUpsert = await slotsIter.next();
  assert.equal(slotUpsert.done, false);
  assert.equal(slotUpsert.value.type, "slot_summary_upsert");
  sideSlots = applySlotsWatchEvent(sideSlots, slotUpsert.value);
  assert.deepEqual(sideSlots.map((s) => s.id).sort(), ["doc_1", "task_1", "task_2"]);

  // Disabling compact in commands propagates to compact capability on projected session_upsert
  engine.updateSession("s_proj", (cur) => ({
    ...cur,
    commands: cur.commands.map((c) => (c.id === "compact" ? { ...c, disabled: true } : c)),
  }));
  const sessionEv = await watchIter.next();
  assert.equal(sessionEv.done, false);
  assert.equal(sessionEv.value.type, "session_upsert");
  if (sessionEv.value.type === "session_upsert") {
    assert.deepEqual(sessionEv.value.session.commands, []);
    assert.equal(sessionEv.value.session.capabilities.compact?.available, false);
  }

  // Deleting task_2 notifies slotsIter, NOT timeline-only watchIter
  engine.deleteSlot("s_proj", "task_2");
  const slotDel = await slotsIter.next();
  assert.equal(slotDel.done, false);
  assert.equal(slotDel.value.type, "slot_deleted");
  sideSlots = applySlotsWatchEvent(sideSlots, slotDel.value);
  assert.deepEqual(sideSlots.map((s) => s.id).sort(), ["doc_1", "task_1"]);

  watchAc.abort();
  slotsAc.abort();
});

test("upsertChecklistSlot enriches summary/ext counters, supports failed status, and honors silent mode", async () => {
  const engine = new AapSessionEngine();
  engine.registerSession(sampleSession("s_todo"));
  const now = "2026-12-01T10:00:00Z";

  const watchAc = new AbortController();
  const watchIter = engine
    .watchSession("s_todo", 10, watchAc.signal, { slotKinds: ["timeline", "checklist"] })
    [Symbol.asyncIterator]();
  const initEv = await watchIter.next();
  assert.equal(initEv.done, false);
  assert.equal(initEv.value.type, "snapshot");

  // Silent replay update updates state without emitting events
  engine.upsertChecklistSlot(
    "s_todo",
    { id: "todos", kind: "checklist", role: "plan", title: "Todos", status: "running", updated_at: now },
    [
      { id: "step_1", text: "Step one", status: "completed" },
      { id: "step_2", text: "Step two", status: "in_progress" },
      { id: "step_3", text: "Step three", status: "failed" },
    ],
    { silent: true },
  );
  const snap1 = engine.getSnapshot("s_todo", 10, { slotKinds: ["checklist"] });
  assert.equal(snap1.slots.length, 1);
  assert.equal(snap1.slots[0]!.summary, "1/3");
  assert.equal(snap1.slots[0]!.ext?.["aap/checklist_done"], 1);
  assert.equal(snap1.slots[0]!.ext?.["aap/checklist_total"], 3);
  assert.equal(snap1.slots[0]!.ext?.["aap/checklist_active"], "Step two");
  assert.equal(snap1.slots[0]!.ext?.["aap/checklist_failed"], true);

  // Live update broadcasts slot_summary_upsert and clears stale active/failed flags when all done
  engine.upsertChecklistSlot(
    "s_todo",
    { id: "todos", kind: "checklist", role: "plan", title: "Todos", status: "completed", updated_at: now },
    [
      { id: "step_1", text: "Step one", status: "completed" },
      { id: "step_2", text: "Step two", status: "completed" },
      { id: "step_3", text: "Step three", status: "skipped" },
    ],
  );
  const liveEv = await watchIter.next();
  assert.equal(liveEv.done, false);
  assert.equal(liveEv.value.type, "slot_summary_upsert");
  if (liveEv.value.type === "slot_summary_upsert") {
    assert.equal(liveEv.value.slot.summary, "2/3");
    assert.equal(liveEv.value.slot.ext?.["aap/checklist_done"], 2);
    assert.equal(liveEv.value.slot.ext?.["aap/checklist_total"], 3);
    assert.equal(liveEv.value.slot.ext?.["aap/checklist_active"], undefined);
    assert.equal(liveEv.value.slot.ext?.["aap/checklist_failed"], undefined);
  }
  const slotSnap = engine.getSlotSnapshot("s_todo", "todos");
  assert.equal(slotSnap.kind, "checklist");
  if (slotSnap.kind === "checklist") {
    assert.deepEqual(
      slotSnap.entries.map((e) => `${e.id}:${e.status}`),
      ["step_1:completed", "step_2:completed", "step_3:skipped"],
    );
  }

  watchAc.abort();
});
