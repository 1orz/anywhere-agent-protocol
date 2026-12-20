import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import type WebSocket from "ws";

import { AapError, type Turn } from "@anywhere-labs/aap";
import { CodexAdapter } from "../src/adapter.js";
import { DesktopRouter } from "../src/desktop.js";
import { PAGINATED_BASE_SEQ, boundTurnsByBytes } from "../src/pagination.js";
import { CodexRpc, CodexRpcError } from "../src/rpc.js";
import { FakeRpc } from "./fake-rpc.js";

function makeRawTurn(n: number, extraItems: any[] = []) {
  return {
    id: `turn_${String(n).padStart(3, "0")}`,
    status: "completed",
    startedAt: 1_700_000_000 + n * 10,
    completedAt: 1_700_000_000 + n * 10 + 5,
    items: [
      { id: `u_${n}`, type: "userMessage", content: [{ type: "text", text: `User ${n}` }] },
      { id: `a_${n}`, type: "agentMessage", text: `Assistant ${n}` },
      ...extraItems,
    ],
  };
}

async function setupAdapter(t: TestContext, rpc = new FakeRpc()) {
  rpc.willRespond("initialize", {});
  rpc.willRespond("model/list", { data: [] });
  rpc.willRespond("permissionProfile/list", { data: [] });
  const adapter = await CodexAdapter.connect({ rpc });
  t.after(() => adapter.close());
  return { adapter, rpc };
}

test("paginated thread hydrates only bounded tail via thread/turns/list and lazily loads older pages without rotating epoch", async (t) => {
  const { adapter, rpc } = await setupAdapter(t);
  const allTurns = Array.from({ length: 12 }, (_, i) => makeRawTurn(i + 1)); // turn_001 .. turn_012

  rpc.willRespond("thread/list", {
    data: [{ id: "big", cwd: "/repo", preview: "User 1", historyMode: "paginated" }],
  });
  rpc.willRespond("thread/read", {
    thread: { id: "big", cwd: "/repo", preview: "User 1", historyMode: "paginated", turns: [] },
  });
  // Newest 4 turns in descending order (turn_012 .. turn_009)
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(8, 12).reverse(),
    nextCursor: "cur_8",
    backwardsCursor: "cur_8",
  });

  const snap = await adapter.getSnapshot({ session_id: "big", max_turns: 4 }, {});
  assert.equal(snap.has_more, true);
  assert.deepEqual(
    snap.turns.map((turn) => turn.id),
    ["turn_009", "turn_010", "turn_011", "turn_012"],
  );
  assert.deepEqual(
    snap.turns.map((turn) => turn.seq),
    [PAGINATED_BASE_SEQ, PAGINATED_BASE_SEQ + 1, PAGINATED_BASE_SEQ + 2, PAGINATED_BASE_SEQ + 3],
  );
  // Never triggered deprecated full-history thread/read(includeTurns: true)
  const readCalls = rpc.calls.filter((c) => c.method === "thread/read");
  assert.equal(readCalls.length, 1);
  assert.deepEqual(readCalls[0]!.params, { threadId: "big", includeTurns: false });
  assert.equal(rpc.calls.some((c) => c.method === "thread/resume"), false);

  // Page 2: lazily load 4 older turns (turn_008 .. turn_005)
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(4, 8).reverse(),
    nextCursor: "cur_4",
    backwardsCursor: "cur_4",
  });
  const slice1 = await adapter.getTimeline(
    { session_id: "big", epoch: snap.epoch, before_turn_seq: snap.turns[0]!.seq, max_turns: 4 },
    {},
  );
  assert.equal(slice1.epoch, snap.epoch);
  assert.equal(slice1.has_more, true);
  assert.deepEqual(
    slice1.turns.map((turn) => turn.id),
    ["turn_005", "turn_006", "turn_007", "turn_008"],
  );
  assert.deepEqual(
    slice1.turns.map((turn) => turn.seq),
    [PAGINATED_BASE_SEQ - 4, PAGINATED_BASE_SEQ - 3, PAGINATED_BASE_SEQ - 2, PAGINATED_BASE_SEQ - 1],
  );

  // Page 3: final older page reaches turn_001 with nextCursor: null -> has_more flips false
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(0, 4).reverse(),
    nextCursor: null,
    backwardsCursor: null,
  });
  const slice2 = await adapter.getTimeline(
    { session_id: "big", epoch: snap.epoch, before_turn_seq: slice1.turns[0]!.seq, max_turns: 4 },
    {},
  );
  assert.equal(slice2.epoch, snap.epoch);
  assert.equal(slice2.has_more, false);
  assert.deepEqual(
    slice2.turns.map((turn) => turn.id),
    ["turn_001", "turn_002", "turn_003", "turn_004"],
  );
  assert.ok(slice2.turns[0]!.seq > 0 && slice2.turns[3]!.seq < slice1.turns[0]!.seq);
});

test("cold-open paginated thread outside thread/list uses bounded pagination and watchSession preserves has_more", async (t) => {
  const { adapter, rpc } = await setupAdapter(t);
  const allTurns = Array.from({ length: 10 }, (_, i) => makeRawTurn(i + 1));

  rpc.willRespond("thread/list", { data: [] });
  rpc.willRespond("thread/read", {
    thread: { id: "cold", cwd: "/repo", preview: "User 1", historyMode: "paginated", turns: [] },
  });
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(7, 10).reverse(),
    nextCursor: "cur_7",
    backwardsCursor: "cur_7",
  });

  const ac = new AbortController();
  const iter = adapter.watchSession({ session_id: "cold", max_turns: 3 }, { signal: ac.signal })[Symbol.asyncIterator]();
  const first = await iter.next();
  ac.abort();
  assert.equal(first.done, false);
  assert.equal(first.value.type, "snapshot");
  assert.equal(first.value.snapshot.has_more, true);
  assert.deepEqual(
    first.value.snapshot.turns.map((turn) => turn.id),
    ["turn_008", "turn_009", "turn_010"],
  );
  assert.equal(
    rpc.calls.some((c) => c.method === "thread/read" && (c.params as any)?.includeTurns === true),
    false,
  );
});

test("subsequent getSnapshot with larger max_turns tops up older pages automatically", async (t) => {
  const { adapter, rpc } = await setupAdapter(t);
  const allTurns = Array.from({ length: 10 }, (_, i) => makeRawTurn(i + 1));

  rpc.willRespond("thread/list", { data: [{ id: "grow", cwd: "/repo", historyMode: "paginated" }] });
  rpc.willRespond("thread/read", {
    thread: { id: "grow", cwd: "/repo", historyMode: "paginated", turns: [] },
  });
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(7, 10).reverse(),
    nextCursor: "cur_7",
  });

  const small = await adapter.getSnapshot({ session_id: "grow", max_turns: 3 }, {});
  assert.equal(small.turns.length, 3);
  assert.equal(small.has_more, true);

  // Asking for 6 turns fetches 3 more older turns without discarding or rotating epoch.
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(4, 7).reverse(),
    nextCursor: "cur_4",
  });
  const larger = await adapter.getSnapshot({ session_id: "grow", max_turns: 6 }, {});
  assert.equal(larger.epoch, small.epoch);
  assert.equal(larger.has_more, true);
  assert.deepEqual(
    larger.turns.map((turn) => turn.id),
    ["turn_005", "turn_006", "turn_007", "turn_008", "turn_009", "turn_010"],
  );
});

test("reload/syncThreadState on paginated thread merges refreshed tail without discarding older loaded pages", async (t) => {
  const { adapter, rpc } = await setupAdapter(t);
  const allTurns = Array.from({ length: 12 }, (_, i) => makeRawTurn(i + 1));

  rpc.willRespond("thread/list", { data: [{ id: "sync", cwd: "/repo", historyMode: "paginated" }] });
  rpc.willRespond("thread/read", {
    thread: { id: "sync", cwd: "/repo", historyMode: "paginated", turns: [] },
  });
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(8, 11).reverse(), // turn_009..turn_011
    nextCursor: "cur_8",
  });
  const snap = await adapter.getSnapshot({ session_id: "sync", max_turns: 3 }, {});

  // Scroll back to load turn_006..turn_008
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(5, 8).reverse(),
    nextCursor: "cur_5",
  });
  await adapter.getTimeline(
    { session_id: "sync", epoch: snap.epoch, before_turn_seq: snap.turns[0]!.seq, max_turns: 3 },
    {},
  );

  // Now turn_012 arrives remotely; reload fetches tail turn_009..turn_012 with tailOlderCursor="cur_8".
  rpc.willRespond("thread/read", {
    thread: { id: "sync", cwd: "/repo", historyMode: "paginated", turns: [] },
  });
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(8, 12).reverse(),
    nextCursor: "cur_8",
  });
  await adapter.runSessionAction({ session_id: "sync", action_id: "reload" }, {});

  const after = await adapter.getSnapshot({ session_id: "sync", max_turns: 7 }, {});
  assert.equal(after.has_more, true);
  assert.deepEqual(
    after.turns.map((turn) => turn.id),
    ["turn_006", "turn_007", "turn_008", "turn_009", "turn_010", "turn_011", "turn_012"],
  );
  assert.equal(
    rpc.calls.some((c) => c.method === "thread/read" && (c.params as any)?.includeTurns === true),
    false,
  );
});

test("rewindSession on paginated thread uses lightweight notLoaded headers and supports both partial and full rewind", async (t) => {
  const { adapter, rpc } = await setupAdapter(t);
  const allTurns = Array.from({ length: 10 }, (_, i) => makeRawTurn(i + 1));

  rpc.willRespond("thread/list", { data: [{ id: "rw", cwd: "/repo", historyMode: "paginated" }] });
  rpc.willRespond("thread/read", {
    thread: { id: "rw", cwd: "/repo", historyMode: "paginated", turns: [] },
  });
  rpc.willRespond("thread/turns/list", {
    data: allTurns.slice(7, 10).reverse(), // turn_008, turn_009, turn_010
    nextCursor: "cur_7",
  });
  await adapter.getSnapshot({ session_id: "rw", max_turns: 3 }, {});

  // 1) Partial rewind keeping turn_008 (removes turn_009, turn_010)
  rpc.willRespond("thread/resume", { thread: { id: "rw", turns: [] } });
  rpc.willRespond("thread/turns/list", {
    data: [
      { id: "turn_010", status: "completed", itemsView: "notLoaded", items: [] },
      { id: "turn_009", status: "completed", itemsView: "notLoaded", items: [] },
      { id: "turn_008", status: "completed", itemsView: "notLoaded", items: [] },
      { id: "turn_007", status: "completed", itemsView: "notLoaded", items: [] },
    ],
    nextCursor: "cur_6",
  });
  rpc.willRespond("thread/revert", {});

  await adapter.rewindSession({ session_id: "rw", after_turn_id: "turn_008" }, {});
  const resumeCall = rpc.calls.find((c) => c.method === "thread/resume");
  assert.equal((resumeCall?.params as any)?.excludeTurns, true);
  assert.equal(
    rpc.calls.some((c) => c.method === "thread/read" && (c.params as any)?.includeTurns === true),
    false,
  );
  const revertCall1 = rpc.calls.filter((c) => c.method === "thread/revert")[0];
  assert.deepEqual(revertCall1?.params, { threadId: "rw", beforeTurnId: "turn_009" });

  // After partial rewind, olderCursor must still be preserved so turn_001..turn_007 remain reachable.
  const midSnap = await adapter.getSnapshot({ session_id: "rw", max_turns: 1 }, {});
  assert.equal(midSnap.has_more, true);
  assert.deepEqual(midSnap.turns.map((turn) => turn.id), ["turn_008"]);

  // 2) Full rewind (after_turn_id: null) locates earliest turn via sortDirection: "asc", limit: 1
  rpc.willRespond("thread/turns/list", {
    data: [
      { id: "turn_008", status: "completed", itemsView: "notLoaded", items: [] },
      { id: "turn_007", status: "completed", itemsView: "notLoaded", items: [] },
    ],
    nextCursor: "cur_6",
  });
  rpc.willRespond("thread/turns/list", {
    data: [{ id: "turn_001", status: "completed", itemsView: "notLoaded", items: [] }],
    nextCursor: "cur_2",
  });
  rpc.willRespond("thread/revert", {});

  await adapter.rewindSession({ session_id: "rw", after_turn_id: null }, {});
  const revertCall2 = rpc.calls.filter((c) => c.method === "thread/revert")[1];
  assert.deepEqual(revertCall2?.params, { threadId: "rw", beforeTurnId: "turn_001" });
  const emptySnap = await adapter.getSnapshot({ session_id: "rw", max_turns: 5 }, {});
  assert.equal(emptySnap.turns.length, 0);
  assert.equal(emptySnap.has_more, false);
});

test("legacy app-server without thread/turns/list falls back to thread/read(includeTurns: true) and caches capability", async (t) => {
  const { adapter, rpc } = await setupAdapter(t);
  const t1 = makeRawTurn(1);
  const t2 = makeRawTurn(2);

  rpc.willRespond("thread/list", {
    data: [
      { id: "legacy1", cwd: "/repo", preview: "User 1" },
      { id: "legacy2", cwd: "/repo", preview: "User 2" },
    ],
  });
  // First thread: includeTurns: false returns empty turns, thread/turns/list fails with -32601 -> fallback read
  rpc.willRespond("thread/read", { thread: { id: "legacy1", cwd: "/repo", preview: "User 1", turns: [] } });
  rpc.willReject("thread/turns/list", new CodexRpcError({ code: -32601, message: "Method not found" }));
  rpc.willRespond("thread/read", { thread: { id: "legacy1", cwd: "/repo", preview: "User 1", turns: [t1] } });

  const s1 = await adapter.getSnapshot({ session_id: "legacy1" }, {});
  assert.deepEqual(s1.turns.map((turn) => turn.id), ["turn_001"]);
  assert.equal(s1.has_more, false);

  // Second thread: adapter remembers thread/turns/list is unsupported and goes straight to includeTurns: true
  rpc.willRespond("thread/read", { thread: { id: "legacy2", cwd: "/repo", preview: "User 2", turns: [t2] } });
  const s2 = await adapter.getSnapshot({ session_id: "legacy2" }, {});
  assert.deepEqual(s2.turns.map((turn) => turn.id), ["turn_002"]);

  const turnsListCalls = rpc.calls.filter((c) => c.method === "thread/turns/list");
  assert.equal(turnsListCalls.length, 1);
  const readCalls = rpc.calls.filter((c) => c.method === "thread/read");
  assert.deepEqual(
    readCalls.map((c) => c.params),
    [
      { threadId: "legacy1", includeTurns: false },
      { threadId: "legacy1", includeTurns: true },
      { threadId: "legacy2", includeTurns: true },
    ],
  );
});

test("ForkHistory uses lightweight thread/turns/list(notLoaded) on paginated source threads", async (t) => {
  const { adapter, rpc } = await setupAdapter(t);
  const inheritedTurn = makeRawTurn(1, [
    { id: "old_q", type: "agentMessage", text: "Old question", questions: [{ title: "Old?" }] },
  ]);
  const localTurn = makeRawTurn(2, [
    { id: "new_q", type: "agentMessage", text: "New question", questions: [{ title: "New?" }] },
  ]);

  rpc.willRespond("thread/list", { data: [{ id: "fork1", cwd: "/repo", forkedFromId: "src1" }] });
  rpc.willRespond("thread/read", {
    thread: { id: "fork1", cwd: "/repo", forkedFromId: "src1", historyMode: "paginated", turns: [] },
  });
  // Fork's own recent turns
  rpc.willRespond("thread/turns/list", {
    data: [localTurn, inheritedTurn],
    nextCursor: null,
  });
  // Source thread's header-only turn list
  rpc.willRespond("thread/turns/list", {
    data: [{ id: "turn_001", status: "completed", itemsView: "notLoaded", items: [] }],
    nextCursor: null,
  });

  const snap = await adapter.getSnapshot({ session_id: "fork1" }, {});
  assert.deepEqual(snap.interactions.map((i) => i.title), ["New?"]);
  const sourceListCall = rpc.calls.find(
    (c) => c.method === "thread/turns/list" && (c.params as any)?.threadId === "src1",
  );
  assert.equal((sourceListCall?.params as any)?.itemsView, "notLoaded");
  assert.equal(
    rpc.calls.some((c) => c.method === "thread/read" && (c.params as any)?.threadId === "src1"),
    false,
  );
});

test("DesktopRouter.follow consumes initialTurnsPage pagination and falls back when server rejects initialTurnsPage", async (t) => {
  const desktop = new FakeRpc();
  desktop.willRespond("initialize", {});
  desktop.willRespond("model/list", { data: [] });
  desktop.willRespond("permissionProfile/list", { data: [] });

  const router = new DesktopRouter(
    { desktop: () => desktop, managed: () => undefined },
    { busy: () => false, locked: () => false },
  );
  const adapter = await CodexAdapter.connect({ rpc: router });
  t.after(() => adapter.close());

  const t1 = makeRawTurn(9);
  const t2 = { ...makeRawTurn(10), status: "inProgress" };

  desktop.willRespond("thread/list", { data: [{ id: "d1", cwd: "/repo", historyMode: "paginated" }] });
  desktop.willRespond("thread/read", { thread: { id: "d1", cwd: "/repo", historyMode: "paginated", turns: [] } });
  desktop.willRespond("thread/turns/list", { data: [t1], nextCursor: "cur_8" });
  desktop.willRespond("thread/loaded/list", { data: ["d1"] });
  desktop.willRespond("thread/resume", {
    thread: { id: "d1", cwd: "/repo", status: { type: "active", activeFlags: [] }, turns: [] },
    initialTurnsPage: { data: [t2, t1], nextCursor: "cur_8", backwardsCursor: "cur_8" },
  });

  const snap = await adapter.getSnapshot({ session_id: "d1", max_turns: 5 }, {});
  assert.equal(snap.session.status, "running");
  assert.equal(snap.has_more, true);
  assert.deepEqual(snap.turns.map((turn) => turn.id), ["turn_009", "turn_010"]);
  const resumeParams = desktop.calls.find((c) => c.method === "thread/resume")?.params as any;
  assert.equal(resumeParams.excludeTurns, true);
  assert.equal(resumeParams.initialTurnsPage.sortDirection, "desc");
  assert.equal(resumeParams.initialTurnsPage.itemsView, "full");

  // Also verify DesktopRouter.follow falls back cleanly when an older server rejects initialTurnsPage with -32602.
  desktop.willRespond("thread/list", { data: [{ id: "d2", cwd: "/repo" }] });
  desktop.willRespond("thread/read", { thread: { id: "d2", cwd: "/repo", turns: [] } });
  desktop.willReject("thread/turns/list", new CodexRpcError({ code: -32601, message: "Method not found" }));
  desktop.willRespond("thread/loaded/list", { data: ["d2"] });
  desktop.willReject("thread/resume", new CodexRpcError({ code: -32602, message: "unknown field `initialTurnsPage`" }));
  desktop.willRespond("thread/resume", {
    thread: { id: "d2", cwd: "/repo", status: { type: "active", activeFlags: [] }, turns: [t2] },
  });
  const snap2 = await adapter.getSnapshot({ session_id: "d2" }, {});
  assert.equal(snap2.session.status, "running");
  assert.deepEqual(snap2.turns.map((turn) => turn.id), ["turn_010"]);
});

test("failed hydration resets st.hydration so subsequent getSnapshot retries and succeeds", async (t) => {
  const { adapter, rpc } = await setupAdapter(t);
  const t1 = makeRawTurn(1);

  rpc.willRespond("thread/list", { data: [{ id: "flaky", cwd: "/repo", historyMode: "paginated" }] });
  rpc.willRespond("thread/read", { thread: { id: "flaky", cwd: "/repo", historyMode: "paginated", turns: [] } });
  rpc.willReject(
    "thread/turns/list",
    new AapError("internal", 'Codex RPC "thread/turns/list" timed out after 45000ms', {
      retryable: true,
      details: { reason: "timeout" },
    }),
  );

  await assert.rejects(adapter.getSnapshot({ session_id: "flaky", max_turns: 5 }, {}), /timed out/);

  // Subsequent retry must re-run hydration cleanly and return turns.
  rpc.willRespond("thread/read", { thread: { id: "flaky", cwd: "/repo", historyMode: "paginated", turns: [] } });
  rpc.willRespond("thread/turns/list", { data: [t1], nextCursor: null });
  const snap = await adapter.getSnapshot({ session_id: "flaky", max_turns: 5 }, {});
  assert.deepEqual(snap.turns.map((turn) => turn.id), ["turn_001"]);
  assert.equal(snap.has_more, false);
});

test("boundTurnsByBytes trims oldest turns when byte budget is exceeded and keeps at least the newest turn", () => {
  const makeTurn = (id: string, seq: number, size: number): Turn => ({
    id,
    seq,
    status: "completed",
    started_at: "2026-01-01T00:00:00.000Z",
    ended_at: "2026-01-01T00:00:01.000Z",
    checkpoint: { files_restorable: false },
    items: [{ id: `${id}_m`, seq: 0, type: "message", parts: [{ type: "text", text: "x".repeat(size) }] }],
  });

  const turns = [makeTurn("t1", 1, 500), makeTurn("t2", 2, 500), makeTurn("t3", 3, 500)];
  const trimmed = boundTurnsByBytes(turns, false, 1200);
  assert.equal(trimmed.has_more, true);
  assert.deepEqual(trimmed.turns.map((t) => t.id), ["t3"]);

  // Single oversized turn is still retained so client makes forward progress.
  const single = boundTurnsByBytes([makeTurn("huge", 1, 5000)], false, 100);
  assert.equal(single.turns.length, 1);
  assert.equal(single.turns[0]!.id, "huge");
  assert.equal(single.has_more, false);
});

class MockSocket extends EventEmitter {
  sent: string[] = [];
  send(data: string, cb?: (err?: Error) => void) {
    this.sent.push(data);
    cb?.();
  }
  terminate() {
    this.emit("close", 1000, Buffer.from("terminated"));
  }
}

test("CodexRpc rejects on per-request timeout, AbortSignal cancellation, and malformed JSON-RPC lines", async () => {
  const socket = new MockSocket();
  const stderrLines: string[] = [];
  const rpc = new CodexRpc(
    { requestTimeoutMs: 5_000, onStderr: (line) => stderrLines.push(line) },
    socket as unknown as WebSocket,
  );
  try {
    // 1) Timeout
    await assert.rejects(
      rpc.request("thread/turns/list", { threadId: "slow" }, { timeoutMs: 25 }),
      (err: unknown) =>
        err instanceof AapError &&
        err.code === "internal" &&
        err.retryable === true &&
        err.details?.reason === "timeout",
    );

    // 2) AbortSignal cancellation
    const ac = new AbortController();
    const cancelledReq = rpc.request("thread/turns/list", { threadId: "abort" }, { signal: ac.signal });
    ac.abort();
    await assert.rejects(
      cancelledReq,
      (err: unknown) => err instanceof AapError && err.code === "cancelled",
    );

    // 3) Malformed JSON-RPC line with leading id rejects pending waiter immediately and logs to stderr
    const badReq = rpc.request("thread/read", { threadId: "corrupt" });
    const sentId = JSON.parse(socket.sent.at(-1)!).id;
    socket.emit("message", Buffer.from(`{"id":${sentId},"result":{"truncated":`));
    await assert.rejects(badReq, /Failed to parse Codex JSON-RPC response/);
    assert.ok(stderrLines.some((l) => l.includes("Failed to parse JSON-RPC message")));

    // 4) Connection stays usable for subsequent valid requests
    const okReq = rpc.request<{ ok: boolean }>("thread/read", { threadId: "ok" });
    const okId = JSON.parse(socket.sent.at(-1)!).id;
    socket.emit("message", Buffer.from(JSON.stringify({ id: okId, result: { ok: true } })));
    assert.deepEqual(await okReq, { ok: true });
  } finally {
    rpc.close();
  }
});
