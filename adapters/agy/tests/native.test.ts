import { writeFile } from "node:fs/promises";
import { installedVersion } from "../src/native/version.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { AgyAgentAdapter } from "../src/adapter.js";
import { decode, frame, type Backend, type Method, type Payload } from "../src/native/connect.js";
import { Handoff } from "../src/native/handoff.js";
import { canonicalFolder } from "../src/native/trajectory.js";

const done = "CORTEX_STEP_STATUS_DONE";
const prompt = { type: "CORTEX_STEP_TYPE_USER_INPUT", status: done, userInput: { items: [{ text: "hello" }] } };
const response = { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: done, plannerResponse: { response: "world" } };

class FakeBackend implements Backend {
  constructor(public kind: Backend["kind"], public id = String(kind)) {}
  calls: Method[] = [];
  commands: Payload[] = [];
  auth = false;
  forkIndex?: number;
  reverted?: Payload;
  appended?: Payload[];
  edits = false;
  previewIndexes: number[] = [];
  emptyPreview?: number;
  child?: FakeBackend;
  sent?: Payload;
  closed = false;
  get exited() { return this.closed; }
  idle = true;
  track = "trajectory";
  project = "project";
  steps: Payload[] = [];
  workspace = process.cwd();
  mode: "normal" | "approval" | "unknown" = "normal";
  async close() { this.closed = true; }
  async *stream(): AsyncIterable<Payload> { yield {}; throw new Error("dropped feed"); }
  async call(method: Method, body: Payload = {}): Promise<Payload> {
    assert.ok(!this.closed, "a retired process cannot be used");
    this.calls.push(method);
    if ((body.cascadeId ?? body.conversationId) === "child" && this.child) return this.child.call(method, body);
    switch (method) {
      case "GetAuthStatus": return { authResult: this.auth ? { hasValidAuth: true } : {} };
      case "GetUserStatus": return { userStatus: { email: "user@example.org" } };
      case "ForkConversation":
        this.forkIndex = body.forkAtStepIndex;
        return { newCascadeId: "branch" };
      case "GetTurnDiff": return { fileDiffs: { "file:///tmp/file": { originalContents: "old", modifiedContents: "new" } } };
      case "GetRevertPreview":
        this.previewIndexes.push(body.stepIndex);
        return { codeEditPreviews: this.edits && this.emptyPreview !== body.stepIndex ? [{}] : [] };
      case "RevertToCascadeStep":
        this.reverted = body;
        this.steps.splice(body.stepIndex + 1);
        return {};
      case "GetSlashCommands":
        if (body.cascadeConfig.plannerConfig.planModel === "MODEL_B") return { commands: [] };
        assert.equal(body.cascadeConfig.plannerConfig.planModel, "MODEL_A");
        return { commands: this.commands };
      case "GetCascadeModelConfigData":
        return { clientModelConfigs: [{ modelOrAlias: { model: "MODEL_A" }, label: "Model A" }, { modelOrAlias: { model: "MODEL_B" }, label: "Model B" }] };
      case "ListProjects": return { projectIds: [this.project] };
      case "ReadProjects": return { projects: [
        { id: this.project, projectResources: { resources: [{ folderUri: pathToFileURL(this.workspace).href }] } },
      ] };
      case "StartCascade":
        assert.equal(body.projectEnvConfig.projectId, this.project);
        return { cascadeId: "first" };
      case "GetConversationMetadata": return { metadata: { projectId: this.project }, trajectoryId: this.track };
      case "GetCascadeTrajectory": return {
        trajectory: { trajectoryId: this.track, steps: structuredClone(this.steps) },
        status: this.idle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      };
      case "SendUserCascadeMessage":
        this.sent = body;
        assert.equal(body.cascadeConfig.plannerConfig.planModel, "MODEL_A");
        this.steps.push(body.images?.length ? { ...prompt, userInput: { images: body.images } } : prompt);
        if (this.mode === "unknown") throw new Error("connection lost after delivery");
        if (this.mode === "normal") this.steps.push(...(this.appended ?? [response]));
        else {
          this.idle = false;
          this.steps.push({ type: "CORTEX_STEP_TYPE_GENERIC", status: "CORTEX_STEP_STATUS_WAITING",
            requestedInteraction: { permission: { actionDescription: "Analyzing locked.txt",
              resource: { action: "read_file", target: "/test/locked.txt" }, triggerSource: { type: "TYPE_FORCE_ASK_HOOK" } } } });
        }
        return {};
      case "WaitForConversationFullyIdle": return { timedOut: !this.idle };
      case "HandleCascadeUserInteraction":
        assert.equal(body.interaction.permission.allow, false);
        assert.equal(body.interaction.trajectoryId, this.track);
        assert.equal(body.interaction.stepIndex, this.steps.length - 1);
        this.steps.at(-1)!.status = "CORTEX_STEP_STATUS_ERROR";
        this.steps.push(response);
        this.idle = true;
        return {};
      case "CancelCascadeInvocation":
        this.steps.at(-1)!.status = "CORTEX_STEP_STATUS_CANCELED";
        this.idle = true;
        return {};
      default: return {};
    }
  }
}

async function exercise(run: (state: {
  adapter: AgyAgentAdapter; first: FakeBackend; desktop: FakeBackend; show(): void;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "aap-native-"));
  const first = new FakeBackend("managed");
  const desktop = new FakeBackend("desktop");
  let visible = false;
  const adapter = await AgyAgentAdapter.connect({
    geminiDir: dir, agyCommand: "nonexistent-no-acp", native: {
      managed: async () => first, desktopRunning: async () => visible,
      desktop: async () => visible ? desktop : undefined, idleMs: 0,
    },
  });
  try {
    assert.equal(first.calls.length, 0);
    assert.equal(adapter.createAppDataDir, "antigravity");
    await adapter.createSession({ cwd: process.cwd(), title: "test" }, {});
    await run({ adapter, first, desktop, show: () => { visible = true; } });
  } finally {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const request = { session_id: "first", client_msg_id: "a", parts: [{ type: "text" as const, text: "hello" }] };
async function until(adapter: AgyAgentAdapter, state: "approval" | "idle") {
  for (let i = 0; i < 200; ++i) {
    const snap = await adapter.getSnapshot({ session_id: "first" }, {});
    if (state === "approval" ? snap.interactions.length > 0 : snap.session.status === "idle") return snap;
    await wait(10);
  }
  throw new Error("Timeout waiting for " + state);
}

test("native AAP uses the real project, deduplicates, and follows the same trajectory on desktop", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    assert.ok(first.calls.includes("UpdateConversationAnnotations"));
    const results = await Promise.all([adapter.send(request, {}), adapter.send(request, {})]);
    assert.deepEqual(results[0], results[1]);
    const snap = await until(adapter, "idle");
    assert.deepEqual(snap.turns[0]?.items.map(item => item.type), ["user", "message"]);
    assert.equal(first.calls.filter(x => x === "SendUserCascadeMessage").length, 1);
    desktop.steps = [...first.steps];
    show();
    await adapter.send({ ...request, client_msg_id: "b" }, {});
    assert.ok(first.closed);
    assert.equal((await until(adapter, "idle")).turns.length, 2);
    assert.equal(desktop.calls.filter(x => x === "SendUserCascadeMessage").length, 1);
  });
});

test("a dropped stream and desktop startup do not move an approval or resend the prompt", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    first.mode = "approval";
    await adapter.send(request, {});
    const snap = await until(adapter, "approval");
    show();
    const interaction = snap.interactions[0]!;
    await adapter.interact({ session_id: "first", interaction_id: interaction.id, action_id: "deny" }, {});
    await until(adapter, "idle");
    assert.equal(first.calls.filter(c => c === "HandleCascadeUserInteraction").length, 1);
    assert.equal(first.calls.filter(c => c === "SendUserCascadeMessage").length, 1);
    assert.equal(desktop.calls.length, 0);
  });
});

test("cancellation uses the original backend and closes its pending permission", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    first.mode = "approval";
    await adapter.send(request, {});
    await until(adapter, "approval");
    show();
    await adapter.interrupt({ session_id: "first" }, {});
    const snap = await until(adapter, "idle");
    assert.equal(snap.turns[0]?.status, "interrupted");
    assert.equal(snap.interactions.length, 0);
    assert.ok(first.calls.includes("CancelCascadeInvocation"));
    assert.equal(desktop.calls.length, 0);
  });
});

test("changed tool result blocks handoff even when both snapshots are idle", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    await adapter.send(request, {});
    await until(adapter, "idle");
    desktop.steps = [prompt, { ...response, status: "CORTEX_STEP_STATUS_CANCELED" }];
    show();
    await assert.rejects(adapter.send({ ...request, client_msg_id: "b" }, {}), /histories disagree/);
    assert.ok(!desktop.calls.includes("SendUserCascadeMessage"));
  });
});

test("desktop disappearance requires confirmed exit and matching project and trajectory", async () => {
  const desk = new FakeBackend("desktop");
  const other = new FakeBackend("managed");
  desk.steps = [prompt, response];
  other.steps = [...desk.steps, { type: "CORTEX_STEP_TYPE_SYSTEM_MESSAGE", status: done,
    systemMessage: { message: "All your background tasks have been stopped due to server restart." } }];
  let visible = true, running = true;
  const router = new Handoff({ managed: async () => other, desktop: async () => visible ? desk : undefined,
    running: async () => running, idleMs: 0 });
  const lease = await router.acquire("first");
  lease.release(lease.view);
  visible = false;
  await assert.rejects(router.acquire("first"), /Reconnect/);
  assert.equal(other.calls.length, 0);
  running = false;
  other.project = "different";
  await assert.rejects(router.acquire("first"), /histories disagree/);
  other.project = desk.project;
  const target = await router.acquire("first");
  assert.equal(target.backend, other);
  target.release(target.view);
  await router.close();
  assert.ok(!desk.closed);
});

test("another active conversation delays retirement, while new conversations prefer desktop", async () => {
  const desk = new FakeBackend("desktop");
  const old = new FakeBackend("managed");
  old.steps = [prompt, response];
  let visible = false;
  const router = new Handoff({ managed: async () => old, desktop: async () => visible ? desk : undefined,
    running: async () => visible, idleMs: 0 });
  const a = await router.acquire("a");
  const b = await router.acquire("b");
  a.release(a.view);
  visible = true;
  await router.create(async target => { assert.equal(target, desk); return "c"; });
  const next = await router.acquire("a");
  assert.equal(next.backend, old);
  assert.ok(!old.closed);
  b.release(b.view);
  next.release(next.view);
  await router.close();
});

test("Connect framing handles split UTF-8, coalesced frames and malformed trailers", async () => {
  const item = frame({ text: "你好" });
  const end = frame({});
  end[0] = 2;
  const frames = async function* () { yield item.subarray(0, 16); yield Buffer.concat([item.subarray(16), item, end]); };
  const results = [];
  for await (const value of decode(frames())) results.push(value);
  assert.deepEqual(results, [{ text: "你好" }, { text: "你好" }]);
  await assert.rejects(decode((async function* () { yield Buffer.from([0, 255, 255, 255, 255]); })()).next(), /Invalid/);
  assert.equal(canonicalFolder("C:\\Test\\Project", true), canonicalFolder("c:\\test\\project", true));
});

test("standalone startup reads the installed IDE version and rejects invalid ASAR lengths", async () => {
  const root = await mkdtemp(join(tmpdir(), "aap-version-"));
  try {
    const manifest = Buffer.from(JSON.stringify({ version: "2.40.0" }));
    const index = Buffer.from(JSON.stringify({ files: { "package.json": { offset: "0", size: manifest.length } } }));
    const header = Buffer.alloc(16);
    header.writeUInt32LE(index.length + 8, 4);
    header.writeUInt32LE(index.length, 12);
    const path = join(root, "app.asar");
    const bin = join(root, "bin", "language_server");
    await writeFile(path, Buffer.concat([header, index, manifest]));
    assert.equal(await installedVersion(bin), "2.40.0");
    header.writeUInt32LE(0xffffffff, 12);
    await writeFile(path, header);
    assert.equal(await installedVersion(bin), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("managed turn, independent desktop turn, and AA follow-up share one history", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    await adapter.send(request, {});
    await until(adapter, "idle");
    await first.close();
    desktop.steps = [...first.steps, prompt, { ...response, plannerResponse: { response: "second reply" } }];
    show();
    assert.equal((await adapter.getSnapshot({ session_id: "first" }, {})).turns.length, 2);
    await adapter.send({ ...request, client_msg_id: "third" }, {});
    const snap = await until(adapter, "idle");
    assert.equal(first.closed, true);
    assert.equal(snap.turns.length, 3);
    assert.match(JSON.stringify(snap.turns[1]), /second reply/);
    assert.equal(desktop.calls.filter(m => m === "SendUserCascadeMessage").length, 1);
  });
});

test("a restarted Sidecar recovers observation but refuses a changed or truncated terminal prefix", async () => {
  const first = new FakeBackend("desktop", "old");
  const next = new FakeBackend("desktop", "new");
  const failed = { type: "CORTEX_STEP_TYPE_GENERIC", status: "CORTEX_STEP_STATUS_ERROR" };
  first.steps = [prompt, failed, { ...response, status: "CORTEX_STEP_STATUS_RUNNING" }];
  first.idle = false;
  let desktop = first;
  const router = new Handoff({ managed: async () => { throw Error("unexpected"); }, desktop: async () => desktop,
    running: async () => true });
  const lease = await router.acquire("id");
  lease.release();
  desktop = next;
  next.steps = [prompt];
  await assert.rejects(router.acquire("id"), /histories disagree/);
  next.steps = [prompt, { ...failed, status: "CORTEX_STEP_STATUS_CANCELED" }, response];
  await assert.rejects(router.acquire("id"), /histories disagree/);
  next.steps = [prompt, failed, response];
  const recovered = await router.acquire("id");
  assert.equal(recovered.backend, next);
  recovered.release(recovered.view);
  assert.ok(!next.calls.includes("SendUserCascadeMessage"));
  await router.close();
});

test("a confirmed idle blank draft can retire without a first message", async () => {
  const first = new FakeBackend("managed");
  const router = new Handoff({ managed: async () => first, desktop: async () => undefined, running: async () => false, idleMs: 10 });
  await router.create(async () => "draft");
  for (let i = 0; i < 50 && !first.closed; ++i) await wait(10);
  assert.equal(first.closed, true);
  assert.ok(first.calls.includes("WaitForConversationFullyIdle"));
  await router.close();
});

test("approval raced by the desktop does not abort a healthy turn", async () => {
  await exercise(async ({ adapter, first }) => {
    const call = first.call.bind(first);
    first.call = async (method, body) => {
      const result = await call(method, body);
      if (method === "HandleCascadeUserInteraction") throw Error("already handled");
      return result;
    };
    first.mode = "approval";
    await adapter.send(request, {});
    const it = (await until(adapter, "approval")).interactions[0]!;
    await adapter.interact({ session_id: "first", interaction_id: it.id, action_id: "deny" }, {});
    const final = await until(adapter, "idle");
    assert.equal(final.turns.at(-1)?.status, "completed");
    assert.equal(final.interactions.length, 0);
    assert.equal(first.calls.filter(m => m === "HandleCascadeUserInteraction").length, 1);
  });
});

test("same-length desktop completion, rewritten text and thinking settle the original items", async () => {
  await exercise(async ({ adapter, first }) => {
    first.steps = [prompt, { ...response, status: "CORTEX_STEP_STATUS_RUNNING", plannerResponse: { response: "Hel", thinking: "draft" } }];
    first.idle = false;
    const state = adapter["managedSessions"].get("first")!;
    state.hydrated = false;
    state.everHydratedOnce = false;
    const get = first.call.bind(first);
    first.call = async (method, body) => {
      const result = await get(method, body);
      if (method === "GetCascadeTrajectory") {
        first.steps = [prompt, { ...response, plannerResponse: { response: "Final text", thinking: "edited" } }];
        first.idle = true;
      }
      return result;
    };
    await adapter.getSnapshot({ session_id: "first" }, {});
    const snap = await until(adapter, "idle");
    const items = snap.turns.at(-1)?.items;
    assert.equal(snap.turns.at(-1)?.status, "completed");
    assert.match(JSON.stringify(items), /Final text/);
    assert.match(JSON.stringify(items), /edited/);
    assert.doesNotMatch(JSON.stringify(items), /Hel|draft/);
    assert.equal(items?.length, 3);
  });
});

test("unreachable Sidecar descriptors and malformed workspace URIs are ignored", async () => {
  const { findSidecar } = await import("../src/native/plugin.js");
  const { localFolder } = await import("../src/native/trajectory.js");
  const dir = await mkdtemp(join(tmpdir(), "aap-stale-"));
  try {
    await writeFile(join(dir, "desktop.json"), JSON.stringify({ pid: process.pid, id: "stale",
      key: "0".repeat(64), socketPath: join(dir, "missing") }), { mode: 0o600 });
    assert.equal(await findSidecar(dir), undefined);
    for (const uri of ["file:///bad%2Fpath", "file://remote/bad", "https://example.com", "file://%", null]) {
      assert.equal(localFolder(uri), undefined);
    }
    const adapter = await AgyAgentAdapter.connect({ geminiDir: dir, native: {
      desktop: async () => undefined, desktopRunning: async () => true, managed: async () => { throw Error("unexpected"); },
    } });
    try {
      assert.equal((await adapter.getAgents({}, {})).agents[0]?.capabilities.create_session.available, false);
      assert.equal((await adapter.inspectContext({ cwd: dir }, {})).capabilities.send.available, false);
    } finally { await adapter.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("tool output updates while running and skipped tools settle", async () => {
  const { projectSteps } = await import("../src/native/trajectory.js");
  const state = { steps: [], approvals: new Map() };
  const changes: Payload[] = [];
  for (const [status, output] of [["RUNNING", "a"], ["RUNNING", "ab"], ["SKIPPED", "ab"]]) {
    projectSteps("first", { idle: false, project: "project", track: "track", steps: [
      { type: "CORTEX_STEP_TYPE_GENERIC", status: "CORTEX_STEP_STATUS_" + status, generic: { output } },
    ] }, state, new FakeBackend("desktop"), e => changes.push(e), async () => ({}));
  }
  assert.deepEqual(changes.map(e => e.rawOutput), ["a", "ab", "ab"]);
  assert.equal(changes.at(-1)?.status, "completed");
});

test("native multi-select questions and MCP forms return structured answers", async () => {
  const { respond } = await import("../src/native/interaction.js");
  const question = { question: "Choose", isMultiSelect: true, options: [{ id: "one", text: "One" }, { id: "two", text: "Two" }] };
  const ctrl = new AbortController();
  const tool = { toolCallId: "tool", title: "Ask" };
  const choice = await respond(async (method, params: any) => {
    assert.equal(method, "elicitation/create");
    assert.equal(params.requestedSchema.properties.q0.type, "array");
    return { action: "accept", content: { q0: ["two"] } };
  }, "first", tool, { askQuestion: { questions: [question] } }, ctrl.signal);
  assert.deepEqual(choice?.askQuestion.responses[0].selectedOptionIds, ["two"]);
  const form = await respond(async () => ({ action: "accept", content: { value: "ok" } }), "first", tool,
    { elicitation: { message: "Input", requestedSchemaJson: "{}" } }, ctrl.signal);
  assert.deepEqual(JSON.parse(form?.elicitation.contentJson), { value: "ok" });
});

test("desktop cancellation reaches both the external observer and AA steering the same task", async () => {
  const { NativeRuntime } = await import("../src/native/runtime.js");
  const desk = new FakeBackend("desktop");
  desk.idle = false;
  desk.steps = [prompt, { ...response, status: "CORTEX_STEP_STATUS_RUNNING" }];
  const call = desk.call.bind(desk);
  desk.call = async (method, body) => {
    if (method === "SendUserCascadeMessage") {
      desk.steps[1]!.status = "CORTEX_STEP_STATUS_CANCELED";
      desk.idle = true;
      return {};
    }
    return call(method, body);
  };
  const runtime = new NativeRuntime({ appDataDir: "antigravity", agyCommand: "unused",
    geminiDir: tmpdir(), defaultCwd: process.cwd(), native: { desktop: async () => desk } });
  let end: string | undefined;
  runtime.onNotification((method, p: any) => { if (method === "native/end") end = p.stopReason; });
  try {
    await runtime.request("session/load", { sessionId: "first" });
    for (let i = 0; i < 100 && desk.calls.filter(c => c === "GetCascadeTrajectory").length < 4; ++i) await wait(5);
    const result = await runtime.request<Payload>("session/prompt", { sessionId: "first", prompt: [{ type: "text", text: "next" }] });
    assert.equal(result.stopReason, "cancelled");
    assert.equal(end, "cancelled");
  } finally { await runtime.close(); }
});

test("commands are discovered per project, validated again, and sent as a native scope item", async () => {
  const server = new FakeBackend("managed");
  const dir = await mkdtemp(join(tmpdir(), "aap-slash-"));
  const info = { name: "plan", type: "SLASH_COMMAND_TYPE_SYSTEM", modelFacingText: "server-only prompt" };
  server.commands = [{ info }, { info: { ...info, name: "custom" }, arguments: [{ name: "required" }] }];
  const adapter = await AgyAgentAdapter.connect({ geminiDir: dir, native: {
    desktopRunning: async () => false, managed: async () => server, idleMs: 0,
  } });
  try {
    const { session } = await adapter.createSession({ cwd: process.cwd() }, {});
    const sid = { session_id: session.id };
    const { commands } = await adapter.getCommands(sid, {});
    assert.equal(session.capabilities.run_command.available, true);
    assert.deepEqual(commands.map(c => [c.name, c.source]), [["plan", "builtin"]]);
    assert.ok(!JSON.stringify(commands).includes(info.modelFacingText));
    await adapter.runCommand({ ...sid, command_id: "plan", args: "only docs" }, {});
    await until(adapter, "idle");
    assert.deepEqual(server.sent?.items, [{ item: { slashCommand: { info } } }, { text: "only docs" }]);
    server.commands = [];
    await assert.rejects(adapter.runCommand({ ...sid, command_id: "plan" }, {}), /unavailable/);
    assert.equal(server.calls.filter(m => m === "SendUserCascadeMessage").length, 1);
    await adapter.send(request, {});
    await until(adapter, "idle");
  } finally {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("native auth, changing the model and a disappearing command invalidate the old catalog", async () => {
  await exercise(async ({ first, adapter }) => {
    const sid = { session_id: "first" };
    const auth = async () => (await adapter.getAgents({}, {})).agents[0]!.auth;
    assert.equal((await auth()).status, "unauthenticated");
    first.auth = true;
    assert.equal((await auth()).status, "unauthenticated");
    assert.equal(first.calls.filter(m => m === "GetAuthStatus").length, 1);
    assert.equal((await adapter.authenticate({ method_id: "terminal-login" }, {})).status, "authenticated");
    assert.equal((await auth()).account_label, "user@example.org");
    first.commands = [{ info: { name: "compact", type: "SLASH_COMMAND_TYPE_SYSTEM" } }];
    await adapter.setSelections({ ...sid, values: { model: "MODEL_B" } }, {});
    await adapter.setSelections({ ...sid, values: { model: "MODEL_A" } }, {});
    assert.equal((await adapter.getCommands(sid, {})).commands[0]?.id, "compact");
    await adapter.setSelections({ ...sid, values: { model: "MODEL_B" } }, {});
    assert.deepEqual((await adapter.getCommands(sid, {})).commands, []);
    assert.equal((await adapter.getSnapshot(sid, {})).session.capabilities.run_command.available, false);
  });
});

test("a native checkpoint enriches the manual notice exactly once, including on replay", async () => {
  await exercise(async ({ first, adapter }) => {
    const sid = { session_id: "first" };
    first.commands = [{ info: { name: "compact", type: "SLASH_COMMAND_TYPE_SYSTEM" } }];
    await adapter.setSelections({ ...sid, values: { model: "MODEL_B" } }, {});
    await adapter.setSelections({ ...sid, values: { model: "MODEL_A" } }, {});
    first.appended = [{ ...response, metadata: { modelUsage: { inputTokens: "101", outputTokens: 5, cacheReadTokens: 50 } } }];
    await adapter.send(request, {});
    await until(adapter, "idle");
    first.appended = [{ type: "CORTEX_STEP_TYPE_CHECKPOINT", status: done, checkpoint: { sessionSummary: "summary" },
      metadata: { modelUsage: { inputTokens: 10, outputTokens: 4 } } }];
    await adapter.runCommand({ ...sid, command_id: "compact" }, {});
    const snap = await until(adapter, "idle");
    assert.equal(snap.session.usage?.input_tokens, 161);
    assert.equal(snap.session.usage?.output_tokens, 9);
    for (let i = 0; i < 2; i++) {
      if (i) await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
      const items = (await until(adapter, "idle")).turns.at(-1)!.items;
      assert.deepEqual(items.map(i => i.type), ["user", "notice"]);
      assert.match(JSON.stringify(items[1]), /summary/);
      assert.equal(items[1]?.ext?.["aap/tokens_before"], 156);
      assert.equal(items[1]?.ext?.["aap/tokens_after"], 14);
    }
  });
});

test("inclusive native fork and rewind, file preview, live and replayed plan and edit", async () => {
  await exercise(async ({ first, adapter }) => {
    await adapter.send(request, {});
    const original = await until(adapter, "idle");
    const sid = { session_id: "first" };
    const target = original.turns[0]!.id;
    first.edits = true;
    first.appended = [
      { ...response, plannerResponse: { toolCalls: [{ name: "update_steps", id: "todo",
        argumentsJson: JSON.stringify({ steps: [{ title: "Write", status: "completed" }] }) }] } },
      { type: "CORTEX_STEP_TYPE_CODE_ACTION", status: done, codeAction: {} }, response,
    ];
    await adapter.send({ ...request, client_msg_id: "next" }, {});
    for (let i = 0; i < 2; i++) {
      if (i) await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
      const snap = await until(adapter, "idle");
      assert.equal(snap.turns.length, 2);
      assert.equal(snap.turns[0]?.checkpoint?.files_restorable, true);
      assert.ok(snap.slots.some(slot => slot.kind === "checklist"));
      const edit = snap.turns[1]?.items.find(item => item.type === "tool" && item.kind === "edit");
      assert.ok(edit?.type === "tool" && edit.diffs?.length && edit.locations?.length);
    }
    await adapter.forkSession({ ...sid, upto_turn_id: target }, {});
    assert.equal(first.forkIndex, 1);
    await assert.rejects(adapter.rewindSession({ ...sid, after_turn_id: null }, {}), /retained turn/);
    await assert.rejects(adapter.rewindSession({ ...sid, after_turn_id: target, mode: "files" }, {}), /only files/);
    first.steps.push(prompt, response);
    await assert.rejects(adapter.rewindSession({ ...sid, after_turn_id: target }, {}), /history has changed/);
    first.steps.splice(-2);
    await adapter.rewindSession({ ...sid, after_turn_id: target, mode: "both" }, {});
    assert.deepEqual(first.reverted, { cascadeId: "first", stepIndex: 1, conversationOnly: false });
    const after = await until(adapter, "idle");
    assert.equal(after.turns.length, 1);
    assert.equal(after.slots.length, 0);
    assert.notEqual(after.epoch, original.epoch);
  });
});

test("native child prompts target only the linked child and approvals bubble to its parent", async () => {
  await exercise(async ({ first, adapter }) => {
    first.child = new FakeBackend("managed");
    first.child.steps = [response];
    first.appended = [{ type: "CORTEX_STEP_TYPE_INVOKE_SUBAGENT", status: done,
      invokeSubagent: { results: [{ conversationId: "child" }] } }, response];
    await adapter.send(request, {});
    const snap = await until(adapter, "idle");
    assert.ok(snap.turns[0]?.items.some(i => i.type === "slot_ref"));
    const q = { session_id: "first", slot_id: "subagent:child" };
    first.child.mode = "approval";
    const result = await adapter.send({ ...request, ...q, client_msg_id: "child-message" }, {});
    assert.equal(result.outcome, "started");
    assert.equal((await until(adapter, "approval")).interactions[0]?.slot_id, q.slot_id);
    await adapter.interrupt(q, {});
    await wait(500);
    const end = await adapter.getSlot(q, {});
    assert.equal(end.slot.status, "cancelled");
    assert.ok(end.kind === "timeline" && end.turns.at(-1)?.status === "interrupted");
    assert.equal(first.calls.filter(method => method === "SendUserCascadeMessage").length, 2);
    assert.equal((await until(adapter, "idle")).turns.length, 1);
  });
});

test("native interaction variants use once-only decisions and decline invalid or missing targets", async () => {
  const { respond } = await import("../src/native/interaction.js");
  const answer = (req: Payload, reply: Payload = {}) => respond(async () => reply, "first",
    { toolCallId: "id", title: "tool" }, req, new AbortController().signal);
  const deny = { outcome: { outcome: "selected", optionId: "deny" } };
  for (const kind of ["runCommand", "openBrowserUrl", "runExtensionCode", "executeBrowserJavascript",
    "captureBrowserScreenshot", "clickBrowserPixel", "browserAction", "openBrowserSetup", "confirmBrowserSetup",
    "sendCommandInput", "readUrlContent", "mcp", "approvalInteraction"]) {
    assert.deepEqual(await answer({ [kind]: {} }, deny), { [kind]: { confirm: false } });
  }
  assert.deepEqual(await answer({ filePermission: { absolutePathUri: "file:///tmp/test" } }, deny),
    { filePermission: { absolutePathUri: "file:///tmp/test", allow: false, scope: "PERMISSION_SCOPE_ONCE" } });
  const deployTarget = { domain: "example.org" };
  assert.deepEqual(await answer({ deploy: { deployTargetOptions: [deployTarget] } },
    { action: "accept", content: { target: "0", subdomain: "test" } }), { deploy: { deployTarget, subdomain: "test" } });
  assert.deepEqual(await answer({ deploy: {} }), { deploy: { cancel: true } });
  for (const elicitation of [{ requestedSchemaJson: "{" }, { mode: "url", url: "javascript:void(0)" }, { mode: "url", url: "%" }]) {
    assert.deepEqual(await answer({ elicitation }), { elicitation: { action: "decline" } });
  }
  const askQuestion = { questions: [{ question: "Choose", options: [{ id: "a", text: "A" }] }] };
  for (const content of [{ q0: "custom" }, { q0: "a", q0_other: "custom" }]) {
    const result = await answer({ askQuestion }, { action: "accept", content });
    assert.equal(result?.askQuestion.responses[0].writeInResponse, "custom");
  }
});

test("Sidecar health is cached only for the same reachable descriptor", async () => {
  const { findSidecar } = await import("../src/native/plugin.js");
  const { createServer } = await import("node:http");
  const dir = await mkdtemp(join(tmpdir(), "aap-"));
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\aap-" + crypto.randomUUID() : join(dir, "s");
  let probes = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith("ListProjects")) probes++;
    else res.statusCode = 502;
    res.end("{}");
  });
  try {
    await new Promise<void>(resolve => server.listen(socketPath, resolve));
    const publish = (id: string) => writeFile(join(dir, "desktop.json"),
      JSON.stringify({ id, pid: process.pid, socketPath, key: "1".repeat(64) }), { mode: 0o600 });
    await publish("one");
    const first = await findSidecar(dir);
    assert.ok(first);
    assert.equal(await findSidecar(dir), first);
    assert.equal(probes, 1);
    await assert.rejects(first.call("GetUserStatus"));
    assert.ok(await findSidecar(dir));
    assert.equal(probes, 2);
    await publish("two");
    assert.equal((await findSidecar(dir))?.id, "two");
    assert.equal(probes, 3);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("passive agent snapshots never cold-start a managed backend and share live auth probes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aap-discovery-"));
  const first = new FakeBackend("managed");
  const desktop = new FakeBackend("desktop");
  let launches = 0, visible = false;
  const adapter = await AgyAgentAdapter.connect({ geminiDir: dir, native: {
    managed: async () => { launches++; return first; },
    desktop: async () => visible ? desktop : undefined, desktopRunning: async () => visible,
  } });
  const watch = async () => {
    const it = adapter.watchAgents({}, {})[Symbol.asyncIterator]();
    try { assert.equal((await it.next()).value.type, "agents_snapshot"); }
    finally { await it.return?.(); }
  };
  try {
    await adapter.getAgents({}, {});
    await watch();
    assert.equal(launches, 0);
    assert.equal(first.calls.length, 0);
    visible = true;
    desktop.auth = true;
    const [result] = await Promise.all([adapter.getAgents({}, {}), watch()]);
    assert.equal(result.agents[0]?.auth.account_label, "user@example.org");
    assert.equal(desktop.calls.filter(method => method === "GetAuthStatus").length, 1);
    assert.equal(launches, 0);
    visible = false;
    assert.equal((await adapter.authenticate({ method_id: "terminal-login" }, {})).status, "pending_external");
    assert.equal(launches, 1);
    assert.equal((await adapter.getAgents({}, {})).agents[0]?.auth.status, "unauthenticated");
    assert.equal(first.calls.filter(method => method === "GetAuthStatus").length, 1);
  } finally {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("all recoverable boundaries survive hydration, including before an empty preview", async () => {
  await exercise(async ({ adapter, first }) => {
    const sid = { session_id: "first" };
    const edit = { type: "CORTEX_STEP_TYPE_CODE_ACTION", status: done, codeAction: {} };
    first.edits = true;
    first.steps = [prompt, response, prompt, edit, response, prompt, edit, response, prompt, edit];
    const reload = async () => {
      await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
      return (await until(adapter, "idle")).turns.map(t => t.checkpoint?.files_restorable ?? false);
    };
    assert.deepEqual(await reload(), [true, true, true, false]);
    assert.deepEqual(first.previewIndexes, [1, 4, 7]);
    first.previewIndexes.length = 0;
    first.emptyPreview = 7;
    assert.deepEqual(await reload(), [true, true, false, false]);
    assert.deepEqual(first.previewIndexes, [1, 4, 7]);
    await adapter.send(request, {});
    await until(adapter, "idle");
    assert.deepEqual(first.previewIndexes, [1, 4, 7], "a text turn has no new file changes to preview");
  });
});

test("image-only prompts keep live attachments, replay one stable user item and permit fork and rewind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aap-image-"));
  try {
    const path = join(dir, "sample.png");
    await writeFile(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY3cAAAAASUVORK5CYII=", "base64"));
    await exercise(async ({ adapter, first }) => {
      const sid = { session_id: "first" };
      await adapter.send({ ...request, parts: [{ type: "attachment", path, media_type: "image/png" }] }, {});
      const live = await until(adapter, "idle");
      const user = live.turns[0]?.items[0];
      assert.equal(first.sent?.images.length, 1);
      assert.ok(user?.type === "user" && user.parts[0]?.type === "attachment");
      assert.equal(user.stable_id, "trajectory:0");
      await adapter.send({ ...request, client_msg_id: "next" }, {});
      await until(adapter, "idle");
      await adapter.forkSession({ ...sid, upto_turn_id: live.turns[0]!.id }, {});
      assert.equal(first.forkIndex, 1);
      await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
      const replay = await until(adapter, "idle");
      const users = replay.turns.flatMap(t => t.items.filter(item => item.type === "user"));
      assert.deepEqual(users.map(item => item.stable_id), ["trajectory:0", "trajectory:2"]);
      const replayed = users[0]?.parts[0];
      assert.ok(replayed?.type === "attachment" && replayed.media_type === "image/png");
      const { readFile } = await import("node:fs/promises");
      assert.deepEqual(await readFile(replayed.path), await readFile(path));
      await adapter.rewindSession({ ...sid, after_turn_id: replay.turns[0]!.id }, {});
      assert.equal(first.reverted?.stepIndex, 1);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a child acquires its own lease before the idle parent returns to the pool", async () => {
  const { ChildTimelines } = await import("../src/native/children.js");
  const server = new FakeBackend("managed");
  server.steps = [{ type: "CORTEX_STEP_TYPE_INVOKE_SUBAGENT", status: done,
    invokeSubagent: { results: [{ conversationId: "child" }] } }];
  server.child = new FakeBackend("managed");
  server.child.idle = false;
  const handoff = new Handoff({ managed: async () => server, running: async () => false,
    desktop: async () => undefined, idleMs: 15 });
  const stop = new AbortController();
  const children = new ChildTimelines(handoff, stop.signal, () => {}, async () => ({}));
  const lease = await handoff.acquire("first");
  const acquire = handoff.acquire.bind(handoff);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  handoff.acquire = async (...args) => { await gate; return acquire(...args); };
  let released = false;
  try {
    const updating = children.update("first", server, lease.view).then(() => {
      lease.release(lease.view);
      released = true;
    });
    await wait(55);
    assert.equal(released, false);
    assert.equal(server.closed, false);
    resume();
    await updating;
    await wait(55);
    assert.equal(server.closed, false);
    server.child.idle = true;
    server.child.steps = [response];
    for (let i = 0; i < 100 && !server.closed; i++) await wait(10);
    assert.equal(server.closed, true);
    assert.equal(children.busy("first"), false);
  } finally {
    resume();
    stop.abort();
    lease.release();
    await handoff.close();
  }
});

test("compaction uses the first model usage past intervening system and user steps", async () => {
  const { projectSteps } = await import("../src/native/trajectory.js");
  const updates: Payload[] = [];
  const steps = [
    { ...response, metadata: { modelUsage: { inputTokens: 700, outputTokens: 10 } } },
    { type: "CORTEX_STEP_TYPE_CHECKPOINT", status: done, checkpoint: { sessionSummary: "ok" } },
    { type: "CORTEX_STEP_TYPE_SYSTEM_MESSAGE", status: done, systemMessage: {} },
    prompt,
    { ...response, metadata: { modelUsage: { inputTokens: 50, cacheReadTokens: "20", outputTokens: 5 } } },
    { ...response, metadata: { modelUsage: { inputTokens: 80, outputTokens: 4 } } },
  ];
  projectSteps("first", { idle: true, project: "project", track: "track", steps },
    { steps: [], approvals: new Map() }, new FakeBackend("managed"), u => updates.push(u), async () => ({}));
  const notice = updates.find(u => u.sessionUpdate === "checkpoint");
  assert.equal(notice?.tokensBefore, 710);
  assert.equal(notice?.tokensAfter, 75);
});

test("permission spec uses the native resource, restricts persistence and passes denial instructions", async () => {
  const { respond } = await import("../src/native/interaction.js");
  const signal = new AbortController().signal;
  const permission = { actionDescription: "Analyzing locked.txt", resource: { action: "read_file", target: "/tmp/locked.txt" },
    triggerSource: { type: "TYPE_FORCE_ASK_HOOK" } };
  const decision = async (optionId: string, fields: Payload = {}) => {
    let request!: Payload;
    const answer = await respond(async (_, params) => {
      request = params as Payload;
      return { outcome: { outcome: "selected", optionId, instruction: "Skip this file" } };
    }, "first", { toolCallId: "read" }, { permission: { ...permission, ...fields } }, signal);
    assert.equal(request.title, "Analyzing locked.txt");
    assert.match(request.description, /read_file\n\/tmp\/locked.txt/);
    return { response: answer?.permission, options: request.options.map((x: Payload) => x.optionId) };
  };
  assert.deepEqual((await decision("conversation")).response,
    { allow: true, scope: "PERMISSION_SCOPE_CONVERSATION", sandboxOverride: false });
  assert.deepEqual((await decision("deny_instruction")).response,
    { allow: false, scope: "PERMISSION_SCOPE_ONCE", sandboxOverride: false, userDenyInstruction: "Skip this file" });
  for (const fields of [{ approvalScopeFilter: ["PERMISSION_SCOPE_ONCE"] },
    { persistSuggestionType: "PERSIST_SUGGESTION_TYPE_BLOCKED" }]) {
    const { response, options } = await decision("conversation", fields);
    assert.ok(!response.allow && !options.includes("conversation"));
  }
});

test("StreamAgentStateUpdates applies same-index replacements and completes without polling", async () => {
  await exercise(async ({ adapter, first }) => {
    const start = first.calls.length;
    first.stream = async function* () {
      const base = { conversationId: "first", trajectoryId: first.track };
      for (const text of ["w", "wo", "world"]) {
        const step = { ...response, status: text === "world" ? done : "CORTEX_STEP_STATUS_RUNNING", plannerResponse: { response: text } };
        const patch = text === "w" ? { indices: [0, 1], steps: [prompt, step] } : { indices: [1], steps: [step] };
        yield { update: { ...base, status: "CASCADE_RUN_STATUS_RUNNING", mainTrajectoryUpdate: { stepsUpdate: { ...patch, totalLength: 2 } } } };
      }
      yield { update: { ...base, status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true } };
    };
    await adapter.send(request, {});
    const snap = await until(adapter, "idle");
    const messages = snap.turns[0]!.items.filter(item => item.type === "message");
    assert.deepEqual(messages.map(item => item.parts), [[{ type: "text", text: "world" }]]);
    assert.equal(first.calls.slice(start).filter(name => name === "GetCascadeTrajectory").length, 1);
    assert.equal(first.sent?.clientMessageId, "a");
    assert.equal(first.sent?.deliveryStrategy, "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION");
  });
});

test("a gap in a native step patch cannot partially mutate the trajectory", async () => {
  const { patchList } = await import("../src/native/feed.js");
  const list = [prompt];
  assert.throws(() => patchList(list, { totalLength: 3, indices: [0, 2], steps: [response, response] }, "steps"));
  assert.deepEqual(list, [prompt]);
});

test("native queued input reads the real 2.40 Step envelope and retains server cancellation identifiers", async () => {
  const { NativeQueue, queuedInput } = await import("../src/native/queue.js");
  // Isolated fixture captured while a read_file approval was pending.
  const stepPayload = Buffer.from("080e20032a0f0a0b08ce9698d90610c8a3fd3118049a016d12104f6e6c7920736179205155455545442e1a120a104f6e6c7920736179205155455545442e2200620d0a0b08fe0b6a06ca0103f001006a0d0a0b08fe0b6a06ca0103f001009a012464343566303532352d306436392d343639312d386161322d343233303562653938656361", "hex").toString("base64");
  const client = "d45f0525-0d69-4691-8aa2-42305be98eca";
  assert.deepEqual(queuedInput(stepPayload), { client, text: "Only say QUEUED." });
  assert.deepEqual(queuedInput(stepPayload.slice(0, 28)), {});
  const queue = new NativeQueue();
  const message = { id: "upstream", recipient: "first", sender: "user", stepPayload,
    deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE" };
  const rows = queue.update({ pendingAgentMessages: [message], indices: [0], totalLength: 1 }, true);
  assert.equal(rows[0]?.id, "native:" + client);
  assert.deepEqual(queue.target(rows[0]!.id), { messageId: "upstream", recipient: "first" });
  assert.deepEqual(queue.update({}, false), []);
  assert.equal(queue.target(rows[0]!.id), undefined);
});

test("native model groups select concrete plan models and preserve quota and legacy values", async () => {
  const { modelEntries, setup, selectedModel } = await import("../src/native/models.js");
  const availableModels = modelEntries({
    groupedModels: { "gemini-4-neon": { displayName: "Gemini Neon", supportedThinkingLevels: [
      { thinkingSuffix: "low", thinkingDisplayName: "Low" }, { thinkingSuffix: "high", thinkingDisplayName: "High" },
    ] } },
    clientModelConfigs: [
      { modelId: "gemini-4-neon-low", modelOrAlias: { model: "MODEL_PLACEHOLDER_M534" }, quotaInfo: { remainingFraction: 0.5 } },
      { modelId: "gemini-4-neon-high", modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
    ],
  });
  const catalog = { availableModels, currentModelId: "MODEL_PLACEHOLDER_M534" };
  const { configOptions } = setup("first", catalog);
  assert.equal(configOptions?.[0]?.options?.length, 1);
  assert.equal(configOptions?.[1]?.currentValue, "low");
  assert.match(JSON.stringify(configOptions), /50% remaining/);
  assert.equal(selectedModel(catalog, "thought_level", "high"), "MODEL_PLACEHOLDER_M532");
  assert.equal(selectedModel(catalog, "model", "MODEL_PLACEHOLDER_M534"), catalog.currentModelId);
  assert.equal(selectedModel(catalog, "thought_level", "unknown"), undefined);
});

test("native tools classify command, search, read, web and MCP fields", async () => {
  const { toolDetails } = await import("../src/native/tools.js");
  const uri = pathToFileURL(process.cwd()).href;
  const cmd = toolDetails({ type: "CORTEX_STEP_TYPE_RUN_COMMAND",
    runCommand: { commandLine: "printf hello", combinedOutput: { full: "hello" }, exitCode: 0, cwd: process.cwd() } });
  assert.equal(cmd.kind, "execute");
  assert.equal((cmd.rawOutput as Payload).output, "hello");
  assert.equal((cmd.rawOutput as Payload).exitCode, 0);
  assert.equal(cmd.locations?.[0]?.path, process.cwd());
  for (const [type, body, kind, title] of [
    ["VIEW_FILE", { viewFile: { absolutePathUri: uri, startLine: 1, endLine: 2 } }, "read", process.cwd()],
    ["GREP_SEARCH", { grepSearch: { searchPathUri: uri, query: "hello" } }, "search", "hello"],
    ["LIST_DIRECTORY", { listDirectory: { directoryPathUri: uri } }, "read", process.cwd()],
    ["FIND", { find: { searchDirectory: process.cwd(), pattern: "*.ts" } }, "search", "*.ts"],
    ["SEARCH_WEB", { searchWeb: { query: "hello" } }, "search", "hello"],
    ["READ_URL_CONTENT", { readUrlContent: { url: "https://example.org" } }, "fetch", "https://example.org"],
    ["MCP_TOOL", { mcpTool: { serverName: "example", toolCall: { name: "echo" } } }, "mcp", "example · echo"],
  ] as const) {
    const card = toolDetails({ type: "CORTEX_STEP_TYPE_" + type, ...body });
    assert.equal(card.kind, kind);
    assert.equal(card.title, title);
  }
});

test("native input sends file and directory scopes, line ranges and media", async () => {
  const { message } = await import("../src/native/trajectory.js");
  const absoluteUri = pathToFileURL(join(process.cwd(), "package.json")).href;
  const dir = pathToFileURL(process.cwd()).href;
  const sent = message("first", [{ type: "resource_link", uri: absoluteUri + "#L1-2" },
    { type: "resource_link", uri: dir }, { type: "resource", resource: { uri: absoluteUri, text: "selection" } },
    { type: "resource", resource: { uri: dir + "/test.pdf", blob: "JVBERg==", mimeType: "application/pdf" } }]);
  assert.deepEqual(sent.items, [{ item: { fileLineRange: { absoluteUri, startLine: 1, endLine: 2 } } },
    { item: { directory: { absoluteUri: dir } } }, { item: { file: { absoluteUri } } }, { text: "selection" }]);
  assert.deepEqual(sent.media, [{ mimeType: "application/pdf", displayName: "test.pdf", inlineData: "JVBERg==" }]);
});

test("desktop detection distinguishes a desktop bundle from CLI names", async () => {
  const { desktopProcess } = await import("../src/native/server.js");
  assert.ok(desktopProcess("/Applications/Antigravity.app/Contents/MacOS/Antigravity", "darwin"));
  assert.ok(desktopProcess("/usr/share/antigravity/antigravity", "linux"));
  assert.ok(desktopProcess('"Antigravity.exe","998"', "win32"));
  for (const platform of ["linux", "darwin"] as const) {
    assert.ok(!desktopProcess("/usr/local/bin/antigravity", platform));
    assert.ok(!desktopProcess("agy", platform));
  }
});

test("a queued second input in the same invocation settles its own AAP turn", async () => {
  await exercise(async ({ adapter, first }) => {
    const second = { ...prompt, userInput: { clientMessageId: "q2", userResponse: "queued" } };
    first.stream = async function* () {
      const base = { conversationId: "first", trajectoryId: first.track };
      yield { update: { ...base, status: "CASCADE_RUN_STATUS_RUNNING", mainTrajectoryUpdate: {
        stepsUpdate: { totalLength: 2, indices: [0, 1], steps: [prompt, response] },
      } } };
      yield { update: { ...base, status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true,
        mainTrajectoryUpdate: { stepsUpdate: { totalLength: 4, indices: [2, 3], steps: [second, response] } } } };
    };
    await adapter.send(request, {});
    const snap = await until(adapter, "idle");
    assert.deepEqual(snap.turns.map(t => t.status), ["completed", "completed"]);
    const user = snap.turns[1]?.items[0];
    assert.ok(user?.type === "user" && user.client_msg_id === "q2");
    assert.equal(first.calls.filter(c => c === "SendUserCascadeMessage").length, 1);
  });
});

test("desktop summary watch consumes updates, archive, restore and delete after the first frame", async () => {
  await exercise(async ({ adapter, desktop, show }) => {
    show();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    desktop.stream = async function* () {
      yield { updates: {} };
      await gate;
      yield { updates: { external: { annotations: { title: "Created" } } } };
      yield { updates: { external: { annotations: { title: "Renamed" } } } };
      yield { updates: { external: { annotations: { archived: true } } } };
      yield { updates: { external: { annotations: { title: "Restored", archived: false } } } };
      yield { deletes: ["external"] };
    };
    const iter = adapter.watchSessions({}, { signal: AbortSignal.timeout(2000) })[Symbol.asyncIterator]();
    await iter.next();
    release();
    const events = [];
    for (let i = 0; i < 5; i++) events.push((await iter.next()).value);
    await iter.return?.();
    assert.match(JSON.stringify(events[0]), /Created/);
    assert.match(JSON.stringify(events[1]), /Renamed/);
    assert.match(JSON.stringify(events[2]), /deleted|removed|delete/);
    assert.match(JSON.stringify(events[3]), /Restored/);
    assert.match(JSON.stringify(events[4]), /deleted|removed|delete/);
  });
});

test("ACP transport accepts the connector's acp argument exactly once and owns its app data directory", async t => {
  const { AgyJsonRpcConnection } = await import("../src/jsonrpc.js");
  const { FakeAgy } = await import("./fake-agy.js");
  const dir = await mkdtemp(join(tmpdir(), "aap-acp-args-"));
  const fake = new FakeAgy();
  const calls: string[][] = [];
  t.mock.method(AgyJsonRpcConnection, "spawn", (command: string, args: string[]) => {
    calls.push([command, ...args]);
    return fake.spawner({ appDataDir: "isolated", args });
  });
  try {
    for (const acpArgs of [["acp"], ["acp", "acp", "--app-data-dir", "wrong", "--app_data_dir=wrong", "--verbose"]]) {
      const adapter = await AgyAgentAdapter.connect({ transport: "acp", agyCommand: "agy", acpArgs,
        primaryAppDataDir: "isolated", geminiDir: dir });
      await adapter.close();
    }
    const expected = ["agy", "acp", "--gemini-dir", dir, "--app-data-dir", "isolated"];
    assert.deepEqual(calls, [expected, [...expected, "--verbose"]]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("grouped models use the selected variant quota and standalone models retain theirs", async () => {
  const { setup } = await import("../src/native/models.js");
  const catalog = { currentModelId: "highId", availableModels: [
    { modelId: "lowId", family: "neon", name: "Low", effort: "low", description: "5% remaining" },
    { modelId: "highId", family: "neon", name: "High", effort: "high", description: "70% remaining" },
    { modelId: "plain", name: "Plain", description: "30% remaining" },
  ] };
  const descriptions = () => setup("first", catalog).configOptions?.[0]?.options?.map(o => "description" in o && o.description);
  assert.deepEqual(descriptions(), ["70% remaining", "30% remaining"]);
  catalog.currentModelId = "plain";
  assert.deepEqual(descriptions(), ["5% remaining", "30% remaining"]);
});

test("incremental code actions deduplicate cumulative diffs within a user turn only", async () => {
  await exercise(async ({ adapter, first }) => {
    first.stream = async function* () {
      const edit = { type: "CORTEX_STEP_TYPE_CODE_ACTION", status: done, codeAction: { description: "Edit" } };
      const steps = [prompt, edit, response, edit, prompt, edit];
      for (const [index, step] of steps.entries()) yield { update: {
        conversationId: "first", trajectoryId: first.track,
        status: index === steps.length - 1 ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
        mainTrajectoryUpdate: { stepsUpdate: { indices: [index], steps: [step], totalLength: index + 1 } },
      } };
    };
    await adapter.send(request, {});
    const snap = await until(adapter, "idle");
    const tools = snap.turns.flatMap(t => t.items.filter(i => i.type === "tool"));
    assert.equal(first.calls.filter(c => c === "GetTurnDiff").length, 3);
    assert.deepEqual(tools.map(it => it.diffs?.length ?? 0), [1, 0, 1]);
  });
});

test("Linux process detection falls back to argv[0] and fails closed only when both ps queries fail", async () => {
  const { desktopRunning } = await import("../src/native/server.js");
  for (const [args, expected] of [
    ["/usr/share/antigravity/antigravity --flag", true],
    ["/bin/sh -c /usr/share/antigravity/antigravity", false],
    ["/usr/bin/agy acp", false],
    ["", true],
  ] as const) {
    const calls: string[] = [];
    assert.equal(await desktopRunning("linux", async (_, flags) => {
      calls.push(flags[2]!);
      if (flags[2] === "exe=") {
        if (args.includes("--flag")) return "  ";
        throw Error("unsupported column");
      }
      return args;
    }), expected);
    assert.deepEqual(calls, ["exe=", "args="]);
  }
});

test("native mode updates only the session annotation, verifies it, and respects policy", async () => {
  await exercise(async ({ first, adapter }) => {
    const call = first.call.bind(first);
    let preset: string | undefined;
    let locked = false, ignore = false;
    first.call = async (method, body = {}) => {
      if (method === "FetchAdminControls") return locked ?
        { adminControlsApplicable: true, agentControls: { permissionPresetLocked: true } } : {};
      if (method === "UpdateConversationAnnotations") {
        assert.equal(body.cascadeId, "first");
        assert.equal(body.mergeAnnotations, true);
        assert.deepEqual(Object.keys(body.annotations), ["permissionPreset"]);
        if (!ignore) preset = body.annotations.permissionPreset;
        return {};
      }
      if (method === "GetAllCascadeTrajectories") return {
        trajectorySummaries: { first: { annotations: { permissionPreset: preset } } },
      };
      return call(method, body);
    };
    const sid = { session_id: "first" };
    const change = (mode: string) => adapter.setSelections({ ...sid, values: { mode } }, {});
    await change("request-review");
    assert.equal(preset, "AGENT_PERMISSION_PRESET_REQUEST_REVIEW");
    await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
    const snap = await adapter.getSnapshot(sid, {});
    assert.equal(snap.session.selections.find(s => s.id === "mode")?.value, "request-review");
    await change("default");
    assert.equal(preset, "AGENT_PERMISSION_PRESET_UNSPECIFIED");
    ignore = true;
    await assert.rejects(change("auto"), /did not confirm/);
    locked = true;
    await assert.rejects(change("turbo"), /host policy/);
    assert.equal(preset, "AGENT_PERMISSION_PRESET_UNSPECIFIED");
  });
  const { allowedModes } = await import("../src/native/mode.js");
  assert.deepEqual(allowedModes({ adminControlsApplicable: true, agentControls: {
    maxPermissionPreset: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
  } }), ["default", "request-review"]);
});

test("creation defaults survive disk cache, managed retirement and a cold permission probe", async t => {
  const dir = await mkdtemp(join(tmpdir(), "aap-presets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let blocked = false, starts = 0, requestedModel: string | undefined;
  const backend = () => {
    const server = new FakeBackend("managed");
    const call = server.call.bind(server);
    server.call = async (method, body = {}) => {
      if (method === "GetCascadeModelConfigData") return {
        defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
        groupedModels: { "gemini-4-neon": { displayName: "Gemini Neon", supportedThinkingLevels: [
          { thinkingSuffix: "low" }, { thinkingSuffix: "high" },
        ] } },
        clientModelConfigs: [
          { modelId: "other", modelOrAlias: { model: "MODEL_A" } },
          { modelId: "gemini-4-neon-low", modelOrAlias: { model: "MODEL_PLACEHOLDER_M534" } },
          { modelId: "gemini-4-neon-high", modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
        ],
      };
      if (method === "GetSlashCommands") return {};
      if (method === "StartCascade") requestedModel = body.requestedModel;
      return call(method, body);
    };
    return server;
  };
  let latest = backend();
  const connect = () => AgyAgentAdapter.connect({
    geminiDir: dir, native: { managed: async () => { starts++; return latest = backend(); },
      desktop: async () => undefined, desktopRunning: async () => blocked, idleMs: 30 },
  });
  const adapter = await connect();
  t.after(() => adapter.close());
  const choices = (s: { selections: { id: string; value?: unknown }[] }) => Object.fromEntries(s.selections.map(x => [x.id, x.value]));
  const expected = { model: "gemini-4-neon", thought_level: "high", mode: "default" };
  assert.deepEqual(choices(await adapter.inspectContext({}, {})), expected);
  const { session } = await adapter.createSession({}, {});
  assert.deepEqual(choices(session), expected);
  assert.equal(requestedModel, "MODEL_PLACEHOLDER_M532");
  assert.deepEqual(choices(await adapter.inspectContext({}, {})), expected);
  for (let i = 0; !latest.exited && i < 100; i++) await wait(10);
  assert.ok(latest.exited);
  const initialStarts = starts;
  assert.deepEqual(choices(await adapter.inspectContext({}, {})), expected);
  assert.equal(starts, initialStarts);
  blocked = true;
  assert.equal(choices(await adapter.inspectContext({}, {})).mode, undefined);
  assert.equal(starts, initialStarts);
  blocked = false;
  const cold = await connect();
  t.after(() => cold.close());
  assert.deepEqual(choices(await cold.inspectContext({}, {})), expected);
  assert.equal(starts, initialStarts + 1);
  assert.ok(latest.calls.includes("FetchAdminControls"));
  assert.ok(!latest.calls.includes("StartCascade"));
});

test("creation rejects bad selections and frozen presets before start and removes only empty failed drafts", async t => {
  const dir = await mkdtemp(join(tmpdir(), "aap-create-"));
  const first = new FakeBackend("managed");
  let frozen = true;
  const call = first.call.bind(first);
  first.call = async (method, body) => {
    if (method === "FetchAdminControls") return { agentControls: { permissionPresetFrozen: frozen } };
    if (method === "UpdateConversationAnnotations") throw new Error("annotation rejected");
    return call(method, body);
  };
  const a = await AgyAgentAdapter.connect({ geminiDir: dir, native: { managed: async () => first,
    desktop: async () => undefined, desktopRunning: async () => false, idleMs: 0 } });
  t.after(async () => { await a.close(); await rm(dir, { recursive: true, force: true }); });
  const create = (selections: Record<string, string>) => a.createSession({ selections }, {});
  for (const invalid of ["mode", "model", "thought_level", "unknown"]) {
    await assert.rejects(create({ [invalid]: "invalid" }), { code: "invalid_argument" });
  }
  await assert.rejects(create({ mode: "turbo" }), { code: "unsupported_capability" });
  assert.ok(!first.calls.includes("StartCascade"));
  frozen = false;
  await assert.rejects(create({ mode: "request-review" }), /annotation rejected/);
  assert.equal(first.calls.filter(m => m === "DeleteCascadeTrajectory").length, 1);
  assert.equal(a["engine"].hasSession("first"), false);
  assert.equal(a["listedIds"].has("first"), false);
  first.steps = [prompt, response];
  await assert.rejects(create({ mode: "request-review" }), /annotation rejected/);
  assert.equal(first.calls.filter(m => m === "DeleteCascadeTrajectory").length, 1);
});

test("native rewind uses retained planModel, preserves unsent choices and never imports transcript model", async () => {
  await exercise(async ({ adapter, first }) => {
    const sid = { session_id: "first" };
    const user = (planModel: string) => ({ ...prompt,
      userInput: { ...prompt.userInput, userConfig: { plannerConfig: { planModel } } } });
    const view = () => adapter.getSnapshot(sid, {});
    const current = async () => (await view()).session.selections.find(s => s.id === "model")?.value;
    const reload = () => adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
    let restores = 0;
    adapter["restoreModelFromTranscript"] = async () => { restores++; };
    assert.equal((await view()).session.capabilities.rewind.available, false);
    first.steps = [user("MODEL_A"), response, user("MODEL_B"), response];
    await reload();
    const snap = await view();
    assert.equal(await current(), "MODEL_B");
    assert.equal(snap.session.capabilities.rewind.available, true);
    await adapter.rewindSession({ ...sid, after_turn_id: snap.turns[0]!.id }, {});
    assert.equal(await current(), "MODEL_A");
    assert.equal((await view()).session.capabilities.rewind.available, false);
    await adapter.setSelections({ ...sid, values: { model: "MODEL_B" } }, {});
    await adapter.rewindSession({ ...sid, after_turn_id: (await view()).turns[0]!.id }, {});
    assert.equal(await current(), "MODEL_B");
    await reload();
    assert.equal(await current(), "MODEL_B");
    assert.equal(restores, 0);
  });
});

test("full and partial summaries distinguish missing, unknown and reset permission presets", async () => {
  await exercise(async ({ adapter, first }) => {
    const call = first.call.bind(first);
    first.call = async (method, body) => method === "GetAllCascadeTrajectories" ? {
      trajectorySummaries: { first: { annotations: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" } } },
    } : call(method, body);
    await adapter.refreshSessionIndex();
    const mode = () => adapter["engine"].getSession("first").selections.find(s => s.id === "mode");
    assert.equal(mode()?.value, "turbo");
    assert.equal(mode()?.tone, "danger");
    const worker = await adapter["pool"].ensureWorker(adapter.createAppDataDir);
    const { NativeRuntime } = await import("../src/native/runtime.js");
    const rpc = worker.rpc;
    assert.ok(rpc instanceof NativeRuntime);
    const frame = (row: Payload) => adapter["handleWorkerNotification"](worker, "native/summaries", {
      sessions: rpc["summaries"]({ first: row }, true),
    });
    frame({ summary: "updated" });
    assert.equal(mode()?.value, "turbo");
    frame({ annotations: { permissionPreset: "FUTURE_PRESET" } });
    assert.equal(mode()?.value, "turbo");
    frame({ annotations: { permissionPreset: "AGENT_PERMISSION_PRESET_AUTO" } });
    assert.equal(mode()?.tone, "warning");
    frame({ annotations: {} });
    assert.equal(mode()?.value, "default");
    assert.equal(mode()?.tone, undefined);
  });
});

test("unavailable presets and retired models cannot leave invalid selections", async () => {
  const { modeSelection, allowedModes } = await import("../src/native/mode.js");
  const { setup } = await import("../src/native/models.js");
  assert.deepEqual(allowedModes({ agentControls: { permissionPresetFrozen: true } }), []);
  const mode = modeSelection("turbo", ["default", "request-review"]);
  assert.equal(mode.value, "default");
  assert.equal(mode.tone, undefined);
  const result = setup("history", { currentModelId: "retired", defaultModelId: "high", availableModels: [
    { modelId: "plain", name: "Plain" },
    { modelId: "high", name: "Neon", family: "neon", effort: "high" },
  ] });
  assert.deepEqual(result.configOptions?.map(o => o.currentValue), ["neon", "high"]);
});

test("legacy models without configOptions still create a model picker", async t => {
  const { FakeAgy } = await import("./fake-agy.js");
  const fake = new FakeAgy();
  const dir = await mkdtemp(join(tmpdir(), "aap-models-"));
  const adapter = await AgyAgentAdapter.connect({ geminiDir: dir, spawner: fake.spawner });
  t.after(async () => { await adapter.close(); await rm(dir, { recursive: true, force: true }); });
  fake.primary().on("session/new", () => ({ sessionId: "legacy", models: { currentModelId: "m2",
    availableModels: [{ modelId: "m1", name: "One" }, { modelId: "m2", name: "Two" }] } }));
  const { session } = await adapter.createSession({}, {});
  assert.equal(session.selections.find(s => s.id === "model")?.value, "m2");
});

test("CLEARED compacted steps are treated as terminal idle and gitFolder.folderUri matches existing projects", async () => {
  const { readView } = await import("../src/native/handoff.js");
  const { projectFor, projectSteps } = await import("../src/native/trajectory.js");
  const fakeBackend = {
    id: "fake",
    kind: "managed" as const,
    async call(method: string) {
      if (method === "GetConversationMetadata") return { trajectoryId: "t1", metadata: { projectId: "p-git" } };
      if (method === "GetCascadeTrajectory") {
        return {
          status: "CASCADE_RUN_STATUS_IDLE",
          trajectory: {
            trajectoryId: "t1",
            cascadeId: "c1",
            steps: [
              { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_CLEARED", userInput: { items: [{ text: "hi" }] } },
              { type: "CORTEX_STEP_TYPE_GENERIC", status: "CORTEX_STEP_STATUS_CLEARED" },
              { type: "CORTEX_STEP_TYPE_CHECKPOINT", status: "CORTEX_STEP_STATUS_CLEARED", checkpoint: { sessionSummary: "compacted" } },
              { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE", plannerResponse: { response: "ok" } },
            ],
          },
        };
      }
      if (method === "ListProjects") return { projectIds: ["outside-of-project", "p-git"] };
      if (method === "ReadProjects") {
        return {
          projects: [
            {
              id: "p-git",
              archived: false,
              projectResources: {
                resources: [{ gitFolder: { folderUri: "file:///tmp/my-git-repo" } }],
              },
            },
          ],
          failedIds: [],
        };
      }
      if (method === "CreateProject") throw new Error("should not create duplicate project for gitFolder");
      return {};
    },
    async *stream() {},
    async close() {},
  };

  const view = await readView(fakeBackend, "c1");
  assert.equal(view.idle, true);

  const emitted: Payload[] = [];
  projectSteps("c1", view, { steps: [], approvals: new Map() }, fakeBackend, (u) => emitted.push(u), async () => ({}));
  const toolUpdate = emitted.find((u) => u.sessionUpdate === "tool_call");
  assert.equal(toolUpdate?.status, "completed");
  const cpUpdate = emitted.find((u) => u.sessionUpdate === "checkpoint");
  assert.equal(cpUpdate?.status, "completed");

  const matched = await projectFor(fakeBackend, "/tmp/my-git-repo");
  assert.equal(matched, "p-git");
});

test("installedVersion reads virtual app.asar directory (Electron) and macOS Info.plist fallback", async () => {
  const { installedVersion } = await import("../src/native/version.js");
  const base = await mkdtemp(join(tmpdir(), "agy-version-test-"));
  try {
    // 1. Electron exposes app.asar as a virtual directory containing package.json
    const electronBundle = join(base, "Electron.app", "Contents");
    const electronExec = join(electronBundle, "Resources", "bin", "language_server");
    await mkdir(join(electronBundle, "Resources", "app.asar"), { recursive: true });
    await writeFile(join(electronBundle, "Resources", "app.asar", "package.json"), JSON.stringify({ version: "2.40.0" }));
    assert.equal(await installedVersion(electronExec), "2.40.0");

    // 2. macOS Info.plist fallback when neither app/package.json nor app.asar is readable
    const plistBundle = join(base, "PlistOnly.app", "Contents");
    const plistExec = join(plistBundle, "Resources", "bin", "language_server");
    await mkdir(join(plistBundle, "Resources", "bin"), { recursive: true });
    await writeFile(
      join(plistBundle, "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>2.41.3</string></dict></plist>`,
    );
    assert.equal(await installedVersion(plistExec), "2.41.3");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("native models sort thought_level options monotonically from weak to strong in both families() and setup()", async () => {
  const { families, setup } = await import("../src/native/models.js");
  const entries = [
    { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)", family: "gemini-4-neon", familyName: "Gemini Neon", effort: "high", effortName: "High" },
    { modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (Extra)", family: "gemini-4-neon", familyName: "Gemini Neon", effort: "xhigh", effortName: "Extra" },
    { modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)", family: "gemini-4-neon", familyName: "Gemini Neon", effort: "medium", effortName: "Medium" },
    { modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)", family: "gemini-4-neon", familyName: "Gemini Neon", effort: "low", effortName: "Low" },
  ];
  const groups = families(entries, "gemini-4-neon-high");
  assert.deepEqual(groups[0]?.thoughtLevels, ["low", "medium", "high", "xhigh"]);
  assert.equal(groups[0]?.defaultThoughtLevel, "high");

  const res = setup("c1", { currentModelId: "gemini-4-neon-high", defaultModelId: "gemini-4-neon-high", availableModels: entries });
  const thoughtOpt = res.configOptions?.find((o) => o.id === "thought_level");
  assert.equal(thoughtOpt?.currentValue, "high");
  assert.deepEqual(
    thoughtOpt?.options?.map((o) => ("value" in o ? o.value : "")),
    ["low", "medium", "high", "xhigh"],
  );

  // Even stale cached families with unsorted thoughtLevels are sorted by buildPreSessionSelections.
  const { buildPreSessionSelections } = await import("../src/mapper.js");
  const pre = buildPreSessionSelections(
    [{ id: "gemini-4-neon", name: "Gemini Neon", thoughtLevels: ["high", "xhigh", "medium", "low"], defaultThoughtLevel: "high" }],
    [],
  );
  const preThought = pre.find((s) => s.id === "thought_level");
  assert.equal(preThought?.value, "high");
  assert.deepEqual(
    preThought?.options?.map((o) => o.value),
    ["low", "medium", "high", "xhigh"],
  );
});

test("native modeSelection uses canonical DEFAULT_AGY_MODES order/labels/descriptions and native/summaries drops empty 0-step placeholders and children", async (t) => {
  const { modeSelection } = await import("../src/native/mode.js");
  const { NativeRuntime } = await import("../src/native/runtime.js");

  const full = modeSelection("turbo", ["default", "request-review", "auto", "turbo"]);
  assert.equal(full.label, "Local Permissions");
  assert.equal(full.value, "turbo");
  assert.deepEqual(
    full.options?.map((o) => [o.value, o.label, Boolean(o.description)]),
    [
      ["request-review", "Request Review", true],
      ["default", "Default", true],
      ["auto", "Auto", true],
      ["turbo", "Turbo", true],
    ],
  );

  // Verify native/summaries drops empty 0-step untitled placeholders and child subagent trajectories.
  const dir = await mkdtemp(join(tmpdir(), "agy-summaries-filter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = new FakeBackend("desktop", "d-filter");
  const adapter = await AgyAgentAdapter.connect({
    geminiDir: dir,
    transport: "native",
    native: { desktop: async () => fake, desktopRunning: async () => true, managed: async () => fake },
  });
  t.after(() => adapter.close());
  const worker = await adapter["pool"].ensureWorker(adapter.createAppDataDir);
  const rpc = worker.rpc;
  assert.ok(rpc instanceof NativeRuntime);
  adapter["handleWorkerNotification"](worker, "native/summaries", {
    sessions: rpc["summaries"]({
      "empty-placeholder": {
        trajectoryId: "t1",
        status: "CASCADE_RUN_STATUS_IDLE",
        createdTime: "2026-11-23T07:43:17Z",
        workspaces: [{ workspaceFolderAbsoluteUri: "file:///tmp/ws" }],
      },
      "child-subagent": {
        trajectoryId: "t2",
        summary: "Subagent task",
        stepCount: 4,
        trajectoryMetadata: { rootConversationId: "real-parent" },
      },
      "real-parent": {
        trajectoryId: "t3",
        summary: "Real conversation",
        stepCount: 3,
        lastModifiedTime: "2026-12-19T12:00:00Z",
      },
    }, true),
  });
  const listed = adapter["engine"].listSessions({}).filter((s) => adapter["isListedAndVisible"](s.id));
  assert.deepEqual(listed.map((s) => s.id), ["real-parent"]);
});

test("readView recovers truncated or huge trajectories via GetCascadeTrajectorySteps and throws when 0 steps survive", async () => {
  const { readView } = await import("../src/native/handoff.js");
  const tailSteps = [
    { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: done, plannerResponse: { response: "orphan" } },
    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: done, userInput: { items: [{ text: "recent turn" }] } },
    { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: done, plannerResponse: { response: "recent reply" } },
  ];
  const calls: string[] = [];
  const hugeBackend: Backend = {
    id: "huge-1",
    kind: "managed",
    supportsStepPages: true,
    async call(method, body = {}) {
      calls.push(method);
      if (method === "GetConversationMetadata") return { trajectoryId: "track-huge", numSteps: 5000, metadata: { projectId: "p1" } };
      if (method === "GetCascadeTrajectorySteps") {
        assert.equal(body.cascadeId, "s-huge");
        assert.equal(body.trajectoryVerbosity, "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI");
        return { steps: tailSteps };
      }
      throw new Error("unexpected call: " + method);
    },
    async *stream() {},
    async close() {},
  };
  const view = await readView(hugeBackend, "s-huge");
  assert.equal(calls.includes("GetCascadeTrajectory"), false, "huge trajectories should skip full GetCascadeTrajectory");
  assert.equal(view.steps.length, 5000);
  // Leading orphan step before first userInput is trimmed so the tail window starts cleanly on a user turn.
  assert.equal(view.startIndex, 3501);
  assert.equal(view.steps[3500], undefined);
  assert.equal(view.steps[3501]?.userInput?.items?.[0]?.text, "recent turn");

  // If GetCascadeTrajectory returns 0 steps despite numTotalSteps > 0 and recovery fails, fail loudly for transcript fallback.
  const emptyTruncated: Backend = {
    id: "trunc-0",
    kind: "managed",
    supportsStepPages: false,
    async call(method) {
      if (method === "GetConversationMetadata") return { trajectoryId: "track-trunc", numSteps: 400, metadata: { projectId: "p1" } };
      if (method === "GetCascadeTrajectory") return { status: "CASCADE_RUN_STATUS_IDLE", numTotalSteps: 400, trajectory: { trajectoryId: "track-trunc", cascadeId: "s-trunc", steps: [] } };
      throw new Error("unsupported");
    },
    async *stream() {},
    async close() {},
  };
  await assert.rejects(readView(emptyTruncated, "s-trunc"), /truncated/i);
});

test("native generic tool steps format stepRenderInfo cleanly and large replays backfill older diffs/checkpoints asynchronously", async () => {
  const { toolDetails } = await import("../src/native/tools.js");
  const edited = toolDetails({
    type: "CORTEX_STEP_TYPE_GENERIC",
    status: done,
    generic: {
      result: {
        stepRenderInfo: {
          titlePrefix: "Edited",
          icon: "edit",
          titleParts: [
            { fileDiff: { uri: "file:///tmp/demo.ts", diffStats: { additions: 5, deletions: 2 } } },
          ],
        },
      },
    },
  });
  assert.equal(edited.kind, "edit");
  assert.equal(edited.title, "Edited demo.ts (+5 -2)");
  assert.deepEqual(edited.locations, [{ path: "/tmp/demo.ts" }]);

  await exercise(async ({ adapter, first }) => {
    const sid = { session_id: "first" };
    const edit = { type: "CORTEX_STEP_TYPE_CODE_ACTION", status: done, codeAction: { description: "Edit file" } };
    first.edits = true;
    first.steps = [];
    // Build 7 user turns, each with 3 codeAction edits (7 cumulative diffs > SYNC_DIFF_LIMIT=4, 6 revert boundaries > 4).
    for (let t = 0; t < 7; t++) {
      first.steps.push(prompt, edit, edit, edit, response);
    }
    await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
    const snap = await until(adapter, "idle");
    assert.equal(snap.turns.length, 7);
    // Latest 4 revert boundaries (turns 2,3,4,5) are marked synchronously right away.
    assert.equal(snap.turns[5]?.checkpoint?.files_restorable, true);
    // Wait briefly for background backfill to populate the earliest turns too without creating extra turns.
    let backfilled = snap;
    for (let i = 0; i < 40; i++) {
      backfilled = await adapter.getSnapshot(sid, {});
      if (backfilled.turns[0]?.checkpoint?.files_restorable && backfilled.turns[0]?.items.some((it) => it.type === "tool" && (it.diffs?.length ?? 0) > 0)) {
        break;
      }
      await wait(25);
    }
    assert.equal(backfilled.turns.length, 7);
    assert.equal(backfilled.turns[0]?.checkpoint?.files_restorable, true);
    assert.ok(backfilled.turns[0]?.items.some((it) => it.type === "tool" && (it.diffs?.length ?? 0) > 0));
  });
});

test("PROD_UI replay projects visible errors, question results, absolute media and edit locations without hidden housekeeping", async () => {
  await exercise(async ({ adapter, first }) => {
    const file = join(process.cwd(), "photo.png");
    const step = (type: string, payload: Payload) => ({ type: "CORTEX_STEP_TYPE_" + type, status: done, ...payload });
    first.steps = [
      step("USER_INPUT", { userInput: { media: [{ mimeType: "image/png", uri: file, displayName: "photo" }] } }),
      step("GENERIC", { metadata: { toolCall: { name: "update_focus", id: "hidden" } },
        generic: { result: { stepRenderInfo: { hidden: true, title: "internal", markdown: "private" } } } }),
      step("SYSTEM_MESSAGE", { systemMessage: { eventType: "fork_notice", renderInfo: { title: "Forked", markdown: "from source" } } }),
      step("SYSTEM_MESSAGE", { systemMessage: { message: "not for display", renderInfo: { hidden: true } } }),
      step("ERROR_MESSAGE", { errorMessage: { shouldShowUser: true, error: { shortError: "Busy", userErrorMessage: "Try later" } } }),
      step("ASK_QUESTION", { askQuestion: { questions: [{ question: "Pick one", options: [{ id: "x", text: "Green" }], selectedOptionIds: ["x"] }] } }),
      step("CODE_ACTION", { codeAction: { actionSpec: { createFile: { path: file } }, actionResult: { edit: { absoluteUri: pathToFileURL(file).href, createFile: true } } } }),
      step("RUN_COMMAND", { runCommand: { commandLine: "pwd", combinedOutput: { full: "unique result" }, exitCode: 0 } }),
      response,
    ];
    await adapter.runSessionAction({ session_id: "first", action_id: "reload" }, {});
    const snap = await until(adapter, "idle");
    const items = snap.turns[0]!.items;
    assert.deepEqual(items.map(it => it.type), ["user", "notice", "notice", "tool", "tool", "tool", "message"]);
    assert.ok(items[0]?.type === "user" && items[0].parts[0]?.type === "attachment" && items[0].parts[0].path === file);
    assert.ok(items[1]?.type === "notice" && items[1].title === "Forked");
    assert.ok(items[2]?.type === "notice" && items[2].kind === "error" && items[2].detail === "Try later");
    assert.ok(items[3]?.type === "tool" && items[3].title === "Pick one" && JSON.stringify(items[3].output).includes("Green"));
    assert.ok(items[4]?.type === "tool" && items[4].kind === "write" && items[4].locations?.[0]?.path === file);
    assert.equal(JSON.stringify(items[5]).split("unique result").length, 2);
    assert.doesNotMatch(JSON.stringify(items), /private|not for display/);
  });
});

test("completed history requests one cumulative diff per edited turn, even for a very long turn", async () => {
  await exercise(async ({ adapter, first }) => {
    const edit = { type: "CORTEX_STEP_TYPE_CODE_ACTION", status: done, codeAction: {} };
    first.steps = [prompt, ...Array(42).fill(edit), response, prompt, edit, response];
    await adapter.runSessionAction({ session_id: "first", action_id: "reload" }, {});
    const snap = await until(adapter, "idle");
    assert.equal(first.calls.filter(m => m === "GetTurnDiff").length, 2);
    assert.deepEqual(snap.turns.map(t => t.items.filter(it => it.type === "tool" && it.diffs?.length).length), [1, 1]);
  });
});

test("native scrollback reads a bounded earlier page without changing the live tail or opening historical approvals", async () => {
  await exercise(async ({ adapter, first }) => {
    const sid = { session_id: "first" };
    const total = 5000;
    const start = total - 1500;
    const steps: Payload[] = Array.from({ length: total }, (_, i) => i % 2 ? response : prompt);
    steps[start - 1] = { type: "CORTEX_STEP_TYPE_RUN_COMMAND", status: "CORTEX_STEP_STATUS_WAITING",
      runCommand: { commandLine: "pwd" }, requestedInteraction: { permission: { actionDescription: "Run" } } };
    const call = first.call.bind(first);
    first.call = async (method, body, signal?: AbortSignal) => {
      if (method === "GetConversationMetadata") return { ...(await call(method, body)), numSteps: total };
      if (method === "GetCascadeTrajectorySteps") return { steps: steps.slice(body?.stepOffset) };
      return call(method, body);
    };
    const requests: Payload[] = [];
    let mode = "ok";
    const server: Backend = first;
    server.stream = async function* (method, body) {
      assert.equal(method, "StreamAgentStateUpdates");
      const bounds = body.initialStepsPageBounds;
      requests.push(bounds);
      const data = steps.slice(bounds.startIndex, bounds.endIndexExclusive);
      if (mode === "lost") return;
      yield { update: {
        conversationId: "first", trajectoryId: mode === "wrong" ? "other" : first.track,
        mainTrajectoryUpdate: { stepsUpdate: {
          totalLength: total, indices: data.map((_, i) => bounds.startIndex + i + (mode === "shifted" ? 1 : 0)), steps: data,
        } },
      } };
    };
    await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
    const snapshot = await adapter.getSnapshot({ ...sid, max_turns: 1000 }, {});
    assert.equal(snapshot.turns[0]?.seq, start + 1);
    assert.equal(snapshot.turns.length, 750);
    assert.ok(snapshot.has_more);
    const read = (before = start + 1, epoch = snapshot.epoch) =>
      adapter.getTimeline({ ...sid, epoch, before_turn_seq: before, max_turns: 2 }, {});
    const page = await read();
    assert.deepEqual(requests, [{ startIndex: start - 768, endIndexExclusive: start }]);
    assert.deepEqual(page.turns.map(t => t.seq), [start - 3, start - 1]);
    assert.deepEqual((await read(page.turns[0]!.seq)).turns.map(t => t.seq), [start - 7, start - 5]);
    assert.equal(page.turns[1]?.items[1]?.type, "tool");
    assert.equal((await read(5)).has_more, false);
    assert.deepEqual((await read(5)).turns.map(t => t.seq), [1, 3]);
    await assert.rejects(read(start + 1, "old"), (e: { code?: string }) => e.code === "epoch_mismatch");
    for (mode of ["shifted", "wrong", "lost"]) await assert.rejects(read(), /history changed/);
    const after = await adapter.getSnapshot({ ...sid, max_turns: 1000 }, {});
    assert.equal(after.turns.length, snapshot.turns.length);
    assert.equal(after.epoch, snapshot.epoch);
    assert.equal(after.interactions.length, 0);
    assert.equal(first.calls.includes("HandleCascadeUserInteraction"), false);
  });
});

test("Connect frame decoder accepts fragmented headers and large bodies, and rejects early EOF", async () => {
  const payload = { text: "消息".repeat(65536) };
  const data = frame(payload);
  const end = frame({});
  end[0] = 2;
  async function* fragments() {
    for (let i = 0; i < 5; ++i) yield data.subarray(i, i + 1);
    for (let i = 5; i < data.length; i += 257) yield data.subarray(i, i + 257);
    yield end;
  }
  const result = [];
  for await (const item of decode(fragments())) result.push(item);
  assert.deepEqual(result, [payload]);
  await assert.rejects(decode((async function* () { yield data.subarray(0, 12); })()).next(), /interrupted/);
});

test("a long last turn expands the same desktop subscription, then pages backwards without replaying a cleared prompt", async () => {
  await exercise(async ({ adapter, first }) => {
    const sid = { session_id: "first" };
    const backend: Backend = first;
    Object.assign(first, { supportsPageUpdate: true });
    const steps = [prompt, response, { ...prompt, userInput: {}, status: "CORTEX_STEP_STATUS_CLEARED" },
      prompt, ...Array(79).fill(response)] as Payload[];
    const requests: Payload[] = [];
    const moves: number[] = [];
    const waiting: Payload[] = [];
    let wake: (() => void) | undefined;
    let closed = 0;
    const frame = (start: number, end: number, initial = false) => ({ update: {
      conversationId: "first", trajectoryId: first.track, fullyIdle: true, status: "CASCADE_RUN_STATUS_IDLE",
      ...(initial ? { turnsUpdate: { turns: [{}, { startStepIndex: 2 }, { startStepIndex: 3 }] } } : {}),
      mainTrajectoryUpdate: { stepsUpdate: { totalLength: steps.length,
        pageBounds: { startIndex: initial ? -50 : start }, steps: steps.slice(start, end),
        indices: steps.slice(start, end).map((_, idx) => start + idx) } },
    } });
    let from = steps.length - 50;
    backend.stream = async function* (method, body, signal) {
      assert.equal(method, "StreamAgentStateUpdates");
      requests.push(body);
      try {
        yield frame(from, steps.length, true);
        while (!signal.aborted) {
          if (!waiting.length) await new Promise<void>(resolve => {
            wake = resolve;
            signal.addEventListener("abort", resolve.bind(undefined, undefined), { once: true });
          });
          if (!signal.aborted) yield waiting.shift()!;
        }
      } finally { closed++; }
    };
    const call = first.call.bind(first);
    first.call = async (method, body = {}) => {
      if (method === "GetConversationMetadata") return { ...await call(method, body), numSteps: steps.length };
      if (method === "RequestAgentStatePageUpdate") {
        assert.equal(body.conversationId, "first");
        assert.equal(body.subscriberId, requests[0]?.subscriberId);
        const next = body.stepPageBounds.startIndex;
        moves.push(next);
        waiting.push(frame(next, from));
        from = next;
        wake?.();
        return {};
      }
      return call(method, body);
    };
    first.calls.length = 0;
    await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
    const it = adapter.watchSession(sid, {})[Symbol.asyncIterator]();
    try {
      const { snapshot } = (await it.next()).value;
      assert.equal(snapshot.load.state, "ready");
      assert.deepEqual(requests[0]?.initialStepsPageBounds, { startIndex: -50 });
      assert.deepEqual(requests[0]?.initialGeneratorMetadatasPageBounds, { startIndex: -1 });
      assert.deepEqual(requests[0]?.initialExecutorMetadatasPageBounds, { startIndex: 0, endIndexExclusive: 0 });
      assert.equal(snapshot.turns.length, 1);
      assert.equal(snapshot.turns[0].seq, 4);
      assert.equal(snapshot.turns[0].items[0].stable_id, "trajectory:3");
      const page = await adapter.getTimeline({ ...sid, max_turns: 1, before_turn_seq: 4, epoch: snapshot.epoch }, {});
      assert.deepEqual(page.turns.map(t => t.seq), [1]);
      assert.equal(page.has_more, false);
      assert.equal(requests.length, 1);
      assert.deepEqual(moves, [3, 2, 0]);
      assert.equal(first.calls.includes("GetCascadeTrajectory"), false);
      assert.equal(first.calls.includes("GetCascadeTrajectorySteps"), false);
      assert.equal((await adapter.getSnapshot(sid, {})).turns.length, 1);
    } finally { await it.return?.(); }
    await wait(5);
    assert.equal(closed, 1);
  });
});

test("an older Sidecar uses an exact independent page and rejects a mismatching trajectory", async () => {
  const { StepWindow } = await import("../src/native/window.js");
  const backend: Backend = Object.assign(new FakeBackend("desktop"), { supportsPageUpdate: false });
  const requests: Payload[] = [];
  let wrong = false;
  backend.stream = async function* (_, body, signal) {
    const bounds = body.initialStepsPageBounds;
    requests.push(bounds);
    const start = Math.max(0, bounds.startIndex < 0 ? 60 + bounds.startIndex : bounds.startIndex);
    const items = Array.from({ length: (bounds.endIndexExclusive ?? 60) - start }, (_, i) => i % 2 ? response : prompt);
    yield { update: { conversationId: "id", trajectoryId: wrong ? "stale" : "track", fullyIdle: true,
      mainTrajectoryUpdate: { stepsUpdate: { totalLength: 60, indices: items.map((_, i) => i + start), steps: items } } } };
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  };
  const reader = new StepWindow(backend, "id", "track");
  try {
    const view = await reader.open("project");
    assert.equal(view.startIndex, 10);
    assert.equal((await reader.read(6, 10)).length, 4);
    assert.deepEqual(requests[1], { startIndex: 6, endIndexExclusive: 10 });
    wrong = true;
    await assert.rejects(reader.read(4, 6), /history changed/);
  } finally { reader.close(); }
});

test("a missing PROD_UI checklist uses only the matching completed step and never projects private tool metadata", async () => {
  await exercise(async ({ adapter, first }) => {
    const toolCall = { name: "update_steps", id: "check" };
    const tool = { type: "CORTEX_STEP_TYPE_GENERIC", status: done, metadata: { toolCall },
      generic: { result: { stepRenderInfo: { hidden: true } } } };
    first.steps = [prompt, tool, response];
    const requests: Payload[] = [];
    let foreign = false;
    const server: Backend = first;
    server.stream = async function* (_, req) {
      requests.push(req);
      const full = { ...tool, metadata: { toolCall: { ...toolCall, id: foreign ? "different" : toolCall.id,
        argumentsJson: JSON.stringify({ steps: [{ title: "Review", status: "done" }] }), thinkingSignature: "private" } } };
      yield { update: { conversationId: "first", trajectoryId: first.track,
        mainTrajectoryUpdate: { stepsUpdate: { totalLength: 3, indices: [1], steps: [full] } } } };
    };
    const sid = { session_id: "first" };
    await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
    assert.deepEqual(requests[0]?.initialStepsPageBounds, { startIndex: 1, endIndexExclusive: 2 });
    assert.equal(requests[0]?.trajectoryVerbosity, "CLIENT_TRAJECTORY_VERBOSITY_FULL");
    const snapshot = await adapter.getSnapshot(sid, {});
    assert.ok(snapshot.slots.some(s => s.id === "todos"));
    assert.doesNotMatch(JSON.stringify(snapshot), /private/);
    assert.deepEqual(snapshot.turns[0]?.items.map(i => i.type), ["user", "message"]);
    foreign = true;
    await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
    assert.ok(!(await adapter.getSnapshot(sid, {})).slots.some(s => s.id === "todos"));
  });
});

test("deep scrolling slides a separate bounded range, reuses overlap and releases both streams", async () => {
  const { StepWindow } = await import("../src/native/window.js");
  const backend: Backend = Object.assign(new FakeBackend("desktop"), { supportsPageUpdate: true });
  const ranges: Payload[] = [];
  const closed: string[] = [];
  const frame = (start: number, end: number) => ({
    update: { conversationId: "test", trajectoryId: "track", fullyIdle: true, mainTrajectoryUpdate: {
      stepsUpdate: { totalLength: 5000,
        indices: Array.from({ length: end - start }, (_, i) => start + i),
        steps: Array.from({ length: end - start }, (_, i) => ({ ...prompt, index: start + i })),
      },
    } },
  });
  let next!: Payload;
  backend.stream = async function* (_, body, signal) {
    ranges.push(body);
    try {
      const bounds = body.initialStepsPageBounds;
      if (bounds.startIndex === -50) {
        yield frame(4950, 5000);
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      } else {
        yield frame(bounds.startIndex, bounds.endIndexExclusive);
        yield frame(next.startIndex, next.endIndexExclusive);
      }
    } finally { closed.push(body.subscriberId); }
  };
  backend.call = async (method, body = {}) => {
    assert.equal(method, "RequestAgentStatePageUpdate");
    assert.equal(body.subscriberId, ranges[1]?.subscriberId);
    next = body.stepPageBounds;
    return {};
  };
  const reader = new StepWindow(backend, "test", "track");
  try {
    await reader.open("project");
    await reader.read(1200, 1400);
    const earlier = await reader.read(1100, 1205);
    assert.deepEqual(next, { startIndex: 1100, endIndexExclusive: 1200 });
    assert.deepEqual(earlier.map(s => s.index), Array.from({ length: 105 }, (_, i) => 1100 + i));
    assert.equal(ranges.length, 2);
  } finally { reader.close(); }
  await wait(5);
  assert.equal(new Set(closed).size, 2);
});

test("an idle window wakes on an external append without treating older pages as live messages", async () => {
  const { StepWindow } = await import("../src/native/window.js");
  const backend: Backend = new FakeBackend("desktop");
  let append!: () => void;
  const gate = new Promise<void>(resolve => { append = resolve; });
  backend.stream = async function* () {
    const frame = (index: number, status: string) => ({ update: {
      conversationId: "first", trajectoryId: "track", status,
      mainTrajectoryUpdate: { stepsUpdate: { totalLength: index + 1, indices: [index], steps: [prompt] } },
    } });
    yield frame(0, "CASCADE_RUN_STATUS_IDLE");
    await gate;
    yield frame(1, "CASCADE_RUN_STATUS_RUNNING");
  };
  const reader = new StepWindow(backend, "first", "track");
  const initial = await reader.open("p");
  const observed = reader.observe(AbortSignal.timeout(1000), () => {});
  append();
  await observed;
  assert.ok(reader.closed);
  assert.ok(initial.idle);
  assert.equal(initial.steps.length, 1);
});

test("native list and child routing come from the agent with an empty local profile", async t => {
  const directory = await mkdtemp(join(tmpdir(), "aap-no-store-"));
  const server = new FakeBackend("managed");
  const call = server.call.bind(server);
  server.call = async (method, body) => method === "GetAllCascadeTrajectories" ? {
    trajectorySummaries: {
      parent: { summary: "Parent", stepCount: 2 },
      child: { summary: "Child", trajectoryMetadata: { rootConversationId: "parent" }, stepCount: 1 },
      archived: { summary: "Archived", annotations: { archived: true }, stepCount: 3 },
    },
  } : call(method, body);
  const adapter = await AgyAgentAdapter.connect({ geminiDir: directory, primaryAppDataDir: "antigravity",
    native: { managed: async () => server, desktop: async () => undefined, desktopRunning: async () => false } });
  t.after(async () => { await adapter.close(); await rm(directory, { recursive: true, force: true }); });
  const list = await adapter.getSessions({}, {});
  assert.deepEqual(list.sessions.map(s => [s.id, s.title]), [["parent", "Parent"]]);
  assert.equal(adapter["subagentParentMap"].get("child"), "parent");
});
