import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";

import type { CallOptions, ContentPart, Snapshot } from "@anywhere-labs/aap";
import { AapError } from "@anywhere-labs/aap";

import { AgyAgentAdapter, type AgyAdapterOptions } from "../src/adapter.js";
import type { AgyCliRunner } from "../src/cli-runner.js";
import { parseAgyAgentsOutput, parseAgyModelsOutput } from "../src/cli-runner.js";
import { DEFAULT_SECONDARY_APP_DATA_DIR, inferSessionAppDataDir } from "../src/store.js";
import { FakeAgy, FakeRpcError } from "./fake-agy.js";

const ctx: CallOptions = { signal: new AbortController().signal };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    await cleanup();
  }
});

function textPart(text: string): ContentPart {
  return { type: "text", text };
}

async function waitFor<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  label = "condition",
  timeoutMs = 2000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeCli(overrides: Partial<AgyCliRunner> = {}): AgyCliRunner {
  return {
    listModels: async () => [
      { modelId: "gemini-3-pro", displayName: "Gemini 3 Pro (High)" },
      { modelId: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5 (High)" },
    ],
    listAgents: async () => [],
    cleanConversation: async (sessionId) => ({ notice: `removed ${sessionId}` }),
    compactConversationDb: async () => ({ notice: "compacted" }),
    readUsage: async () => ({ status: "ok" }),
    ...overrides,
  };
}

interface Harness {
  adapter: AgyAgentAdapter;
  fake: FakeAgy;
  geminiDir: string;
  cwd: string;
  cliCalls: {
    cleanConversation: string[];
    compactConversationDb: Array<{ sessionId: string; mode: string }>;
  };
}

async function setup(options: { adapter?: Partial<AgyAdapterOptions>; cli?: Partial<AgyCliRunner> } = {}): Promise<Harness> {
  const root = mkdtempSync(path.join(os.tmpdir(), "agy-adapter-"));
  const geminiDir = path.join(root, "gemini");
  const cwd = path.join(root, "cwd");
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const fake = new FakeAgy();
  const cliCalls = {
    cleanConversation: [] as string[],
    compactConversationDb: [] as Array<{ sessionId: string; mode: string }>,
  };
  const cli = makeCli({
    cleanConversation: async (sessionId) => {
      cliCalls.cleanConversation.push(sessionId);
      return { notice: `removed ${sessionId}` };
    },
    compactConversationDb: async (sessionId, mode) => {
      cliCalls.compactConversationDb.push({ sessionId, mode });
      return { notice: "compacted" };
    },
    ...options.cli,
  });

  const adapter = await AgyAgentAdapter.connect({
    geminiDir,
    defaultCwd: cwd,
    cliRunner: cli,
    spawner: fake.spawner,
    initTimeoutMs: 5_000,
    ...options.adapter,
  });

  cleanups.push(async () => {
    await adapter.close();
    rmSync(root, { recursive: true, force: true });
  });

  return { adapter, fake, geminiDir, cwd, cliCalls };
}

async function createTestSession(harness: Harness, title = "Test session"): Promise<string> {
  const response = await harness.adapter.createSession({ cwd: harness.cwd, title }, ctx);
  return response.session.id;
}
void createTestSession;

describe("AgyAgentAdapter — agent descriptor & workers", () => {
  it("initializes the primary CLI worker and advertises readiness", async () => {
    const { adapter, fake, geminiDir } = await setup();

    assert.equal(fake.peers.length, 1);
    assert.equal(fake.primary().appDataDir, "antigravity-cli");
    const args = fake.spawnedArgs[0]!;
    assert.ok(!args.includes("acp"));
    assert.deepEqual(args.slice(0, 2), ["--gemini-dir", geminiDir]);

    const { agents } = await adapter.getAgents({}, ctx);
    assert.equal(agents.length, 1);
    assert.equal(agents[0]!.id, "antigravity");
    assert.equal(agents[0]!.status, "ready");
    assert.equal(agents[0]!.version, "1.2.3-test");
    assert.deepEqual(agents[0]!.ext?.["agy/app_data_dirs"], ["antigravity-cli", DEFAULT_SECONDARY_APP_DATA_DIR]);
  });

  it("streams an agents snapshot first", async () => {
    const { adapter } = await setup();
    const iterator = adapter.watchAgents({}, ctx)[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal((first.value as { type: string }).type, "agents_snapshot");
    await iterator.return?.(undefined);
  });
});

describe("AgyAgentAdapter — session creation", () => {
  it("maps session/new config options into selections and persists the title annotation", async () => {
    const { adapter, fake, geminiDir, cwd } = await setup();
    const response = await adapter.createSession(
      { cwd, title: "Native adapter", client_request_id: "req-1" },
      ctx,
    );

    const [newSessionParams] = fake.primary().requestsOf("session/new");
    assert.equal(newSessionParams!.cwd, realpathSync(cwd));

    const session = response.session;
    assert.equal(session.title, "Native adapter");
    assert.equal(session.status, "idle");
    const model = session.selections.find((selection) => selection.id === "model");
    assert.equal(model?.value, "gemini-3-pro");
    assert.deepEqual(
      model?.options?.map((option) => option.value),
      ["gemini-3-pro", "claude-sonnet-5-5"],
    );
    assert.ok(session.selections.some((selection) => selection.id === "mode"));
    assert.ok(session.commands.some((command) => command.name === "compact"));

    const annotation = await import("node:fs").then((fs) =>
      fs.readFileSync(
        path.join(geminiDir, "antigravity-cli", "annotations", `${session.id}.pbtxt`),
        "utf8",
      ),
    );
    assert.match(annotation, /"Native adapter"/u);
  });

  it("deduplicates createSession by client_request_id", async () => {
    const { adapter, fake, cwd } = await setup();
    const first = await adapter.createSession({ cwd, client_request_id: "same" }, ctx);
    const second = await adapter.createSession({ cwd, client_request_id: "same" }, ctx);
    assert.equal(first.session.id, second.session.id);
    assert.equal(fake.primary().requestsOf("session/new").length, 1);
  });

  it("rejects a working directory that does not exist", async () => {
    const { adapter, cwd } = await setup();
    await assert.rejects(
      adapter.createSession({ cwd: path.join(cwd, "missing") }, ctx),
      (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
    );
  });

  it("renames via annotations without prompting the model", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "before" }, ctx)).session.id;

    const renamed = await adapter.renameSession({ session_id: sessionId, title: "after" }, ctx);
    assert.equal(renamed.session.title, "after");
    assert.equal(fake.primary().requestsOf("session/prompt").length, 0);
  });
});

describe("AgyAgentAdapter — turns & streaming", () => {
  it("streams message/thinking/tool/plan updates into one completed turn", async () => {
    const { adapter, fake, cwd } = await setup();
    const session = await adapter.createSession({ cwd, title: "Stream" }, ctx);
    const sessionId = session.session.id;

    let releasePrompt!: (value: unknown) => void;
    fake.primary().promptHandler = () => new Promise((resolve) => (releasePrompt = resolve));

    const sent = await adapter.send(
      { session_id: sessionId, client_msg_id: "m1", parts: [textPart("hello")] },
      ctx,
    );
    assert.equal(sent.outcome, "started");
    assert.equal(fake.primary().requestsOf("session/prompt").length, 1);

    const peer = fake.primary();
    peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi " } });
    peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "there" } });
    peer.update(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking..." },
    });
    peer.update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      title: "Read file",
      kind: "read",
      status: "in_progress",
    });
    peer.update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
      rawOutput: "file contents",
    });
    peer.update(sessionId, {
      sessionUpdate: "plan",
      entries: [
        { content: "Inspect repo", status: "completed" },
        { content: "Implement adapter", status: "in_progress" },
      ],
    });

    releasePrompt({ stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 7 } });

    const snapshot = await waitFor(
      () => adapter.getSnapshot({ session_id: sessionId }, ctx),
      (value: Snapshot) => value.turns[0]?.status === "completed",
      "turn completion",
    );
    const turn = snapshot.turns[0]!;
    const types = turn.items.map((item) => item.type);
    assert.deepEqual(types, ["user", "message", "thinking", "tool", "slot_ref"]);

    const message = turn.items.find((item) => item.type === "message");
    assert.ok(message && message.type === "message");
    assert.deepEqual(message.parts, [textPart("Hi there")]);

    const tool = turn.items.find((item) => item.type === "tool");
    assert.ok(tool && tool.type === "tool");
    assert.equal(tool.status, "completed");
    assert.equal(tool.title, "Read file");

    assert.equal(snapshot.session.status, "idle");
    assert.equal(snapshot.session.usage?.output_tokens, 7);

    const planSlot = await adapter.getSlot({ session_id: sessionId, slot_id: "plan_default" }, ctx);
    assert.equal(planSlot.kind, "checklist");
    if (planSlot.kind === "checklist") {
      assert.deepEqual(
        planSlot.entries.map((entry) => [entry.text, entry.status]),
        [
          ["Inspect repo", "completed"],
          ["Implement adapter", "in_progress"],
        ],
      );
    }
  });

  it("steers a running turn through concurrent session/prompt without prematurely ending the turn", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "Steer" }, ctx)).session.id;

    const resolvers: Array<{ resolve: (value: unknown) => void; reject: (err: unknown) => void }> = [];
    fake.primary().promptHandler = () =>
      new Promise((resolve, reject) => {
        // Mirror real `agy acp`: receiving a new prompt supersedes the previous in-flight prompt immediately.
        const prev = resolvers[resolvers.length - 1];
        resolvers.push({ resolve, reject });
        if (prev) prev.resolve({ stopReason: "end_turn" });
      });

    await adapter.send({ session_id: sessionId, client_msg_id: "m1", parts: [textPart("first")] }, ctx);
    fake.primary().update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "starting..." },
    });

    const steered = await adapter.send(
      { session_id: sessionId, client_msg_id: "m2", parts: [textPart("redirect")], delivery: "steer" },
      ctx,
    );
    assert.equal(steered.outcome, "steered");
    assert.equal(fake.primary().requestsOf("_session/steering").length, 0);

    await waitFor(
      () => fake.primary().requestsOf("session/prompt").length,
      (count) => count === 2,
      "steering session/prompt dispatch",
    );
    const prompts = fake.primary().requestsOf("session/prompt");
    assert.deepEqual(prompts[1]!.prompt, [{ type: "text", text: "redirect" }]);

    // Even after the superseded first prompt resolves, the turn must remain running until the steer prompt finishes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const mid = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(mid.session.status, "running");
    assert.equal(mid.turns.length, 1);
    assert.equal(mid.turns[0]!.status, "running");

    // Second steer in the same turn also supersedes cleanly.
    const steeredAgain = await adapter.send(
      { session_id: sessionId, client_msg_id: "m3", parts: [textPart("actually banana")] },
      ctx,
    );
    assert.equal(steeredAgain.outcome, "steered");
    await waitFor(
      () => fake.primary().requestsOf("session/prompt").length,
      (count) => count === 3,
      "second steering session/prompt dispatch",
    );

    // Output after steering starts a fresh assistant message item below the steered user bubble.
    fake.primary().update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "BANANA" },
    });

    resolvers[2]!.resolve({ stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 15 } });
    const done = await waitFor(
      () => adapter.getSnapshot({ session_id: sessionId }, ctx),
      (value: Snapshot) => value.session.status === "idle",
      "idle after steer",
    );
    assert.equal(done.session.usage?.input_tokens, 120);
    assert.equal(done.session.usage?.output_tokens, 15);
    assert.deepEqual(
      done.turns[0]!.items.map((it) => it.type),
      ["user", "message", "user", "user", "message"],
    );
  });

  it("ignores a superseded prompt rejection while a steering prompt owns the turn", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "SteerReject" }, ctx)).session.id;

    const resolvers: Array<{ resolve: (value: unknown) => void; reject: (err: unknown) => void }> = [];
    fake.primary().promptHandler = () =>
      new Promise((resolve, reject) => {
        resolvers.push({ resolve, reject });
      });

    await adapter.send({ session_id: sessionId, client_msg_id: "m1", parts: [textPart("first")] }, ctx);
    await adapter.send(
      { session_id: sessionId, client_msg_id: "m2", parts: [textPart("redirect")], delivery: "steer" },
      ctx,
    );
    await waitFor(
      () => resolvers.length,
      (count) => count === 2,
      "two active prompt handlers",
    );

    resolvers[0]!.reject(new Error("superseded"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stillRunning = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(stillRunning.session.status, "running");

    resolvers[1]!.resolve({ stopReason: "end_turn" });
    await waitFor(
      () => adapter.getSnapshot({ session_id: sessionId }, ctx),
      (value: Snapshot) => value.session.status === "idle" && value.turns[0]!.status === "completed",
      "completed after final steer settles",
    );
  });

  it("queues a message and drains it after the active turn settles", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "Queue" }, ctx)).session.id;

    const gates: Array<(value: unknown) => void> = [];
    fake.primary().promptHandler = () => new Promise<void>((resolve) => gates.push(() => resolve(undefined)));

    await adapter.send({ session_id: sessionId, client_msg_id: "m1", parts: [textPart("one")] }, ctx);
    const queued = await adapter.send(
      { session_id: sessionId, client_msg_id: "m2", parts: [textPart("two")], delivery: "queue" },
      ctx,
    );
    assert.equal(queued.outcome, "queued");

    const withQueued = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(withQueued.queued.length, 1);

    gates[0]!(undefined);
    await waitFor(
      () => fake.primary().requestsOf("session/prompt").length,
      (count) => count === 2,
      "queued prompt dispatch",
    );
    const drained = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(drained.queued.length, 0);
    assert.equal(drained.turns.length, 2);

    gates[1]!(undefined);
    await waitFor(
      () => adapter.getSnapshot({ session_id: sessionId }, ctx),
      (value: Snapshot) => value.session.status === "idle" && value.turns.every((turn) => turn.status !== "running"),
      "queue drain completion",
    );
  });

  it("interrupts the running turn with session/cancel", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "Interrupt" }, ctx)).session.id;

    let release!: (value: unknown) => void;
    fake.primary().promptHandler = () => new Promise((resolve) => (release = resolve));
    await adapter.send({ session_id: sessionId, client_msg_id: "m1", parts: [textPart("work")] }, ctx);

    await adapter.interrupt({ session_id: sessionId }, ctx);
    assert.ok(fake.primary().hasNotification("session/cancel"));

    const snapshot = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(snapshot.session.status, "idle");
    assert.equal(snapshot.turns[0]!.status, "interrupted");

    // A late prompt resolution must not rewrite the interrupted turn.
    release({ stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const late = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(late.turns[0]!.status, "interrupted");
    assert.equal(late.turns.length, 1);
  });
});

describe("AgyAgentAdapter — interactions", () => {
  it("surfaces request_permission and resolves it with the chosen option", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "Permissions" }, ctx)).session.id;

    let release!: (value: unknown) => void;
    fake.primary().promptHandler = () => new Promise((resolve) => (release = resolve));
    await adapter.send({ session_id: sessionId, client_msg_id: "m1", parts: [textPart("write")] }, ctx);

    const reverse = fake.primary().requestFromAgent("session/request_permission", {
      sessionId,
      title: "Write src/adapter.ts",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });

    const snapshot = await waitFor(
      () => adapter.getSnapshot({ session_id: sessionId }, ctx),
      (value: Snapshot) => value.interactions.length === 1,
      "pending permission interaction",
    );
    const interaction = snapshot.interactions[0]!;
    const allowAction = interaction.actions.find((action) => action.id === "allow-once");
    assert.ok(allowAction);

    const result = await adapter.interact(
      { session_id: sessionId, interaction_id: interaction.id, action_id: allowAction.id },
      ctx,
    );
    assert.equal(result.resolved, true);

    const response = (await reverse) as { outcome: { outcome: string; optionId?: string } };
    assert.deepEqual(response.outcome, { outcome: "selected", optionId: "allow-once" });

    const after = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(after.interactions.length, 0);

    release({ stopReason: "end_turn" });
  });

  it("rejects an unknown interaction action", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "Bad action" }, ctx)).session.id;
    let release!: (value: unknown) => void;
    fake.primary().promptHandler = () => new Promise((resolve) => (release = resolve));
    await adapter.send({ session_id: sessionId, client_msg_id: "m1", parts: [textPart("x")] }, ctx);

    const reverse = fake.primary().requestFromAgent("session/request_permission", {
      sessionId,
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    });

    const snapshot = await waitFor(
      () => adapter.getSnapshot({ session_id: sessionId }, ctx),
      (value: Snapshot) => value.interactions.length === 1,
      "permission interaction",
    );

    await assert.rejects(
      adapter.interact(
        { session_id: sessionId, interaction_id: snapshot.interactions[0]!.id, action_id: "not-an-action" },
        ctx,
      ),
      (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
    );

    // The request still needs an answer so the fake peer does not hang.
    await adapter.interact(
      {
        session_id: sessionId,
        interaction_id: snapshot.interactions[0]!.id,
        action_id: "allow-once",
      },
      ctx,
    );
    await reverse;
    release({ stopReason: "end_turn" });
  });
});

describe("AgyAgentAdapter — selections, actions, fork", () => {
  it("changes the model through set_config_option and rejects unknown values", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "Selections" }, ctx)).session.id;

    const { selections } = await adapter.setSelections(
      { session_id: sessionId, values: { model: "claude-sonnet-5-5" } },
      ctx,
    );
    assert.equal(selections.find((selection) => selection.id === "model")?.value, "claude-sonnet-5-5");
    const [optionParams] = fake.primary().requestsOf("session/set_config_option");
    assert.deepEqual(optionParams, {
      sessionId,
      configId: "model",
      value: "claude-sonnet-5-5",
    });

    await assert.rejects(
      adapter.setSelections({ session_id: sessionId, values: { model: "no-such-model" } }, ctx),
      (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
    );
  });

  it("falls back to session/set_model when set_config_option is unsupported", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "Legacy model" }, ctx)).session.id;
    fake.primary().on("session/set_config_option", () => {
      throw new FakeRpcError(-32601, "Method not found");
    });

    await adapter.setSelections({ session_id: sessionId, values: { model: "claude-sonnet-5-5" } }, ctx);
    const [setModelParams] = fake.primary().requestsOf("session/set_model");
    assert.deepEqual(setModelParams, { sessionId, modelId: "claude-sonnet-5-5" });
  });

  it("forks at the latest turn and refuses turn-level rewinds", async () => {
    const { adapter, fake, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "Fork" }, ctx)).session.id;

    const forked = await adapter.forkSession({ session_id: sessionId, title: "Fork branch" }, ctx);
    assert.notEqual(forked.session.id, sessionId);
    assert.equal(forked.session.title, "Fork branch");
    assert.equal(fake.primary().requestsOf("session/fork").length, 1);

    await assert.rejects(
      adapter.forkSession({ session_id: sessionId, upto_turn_id: "turn_1" }, ctx),
      (err: unknown) => err instanceof AapError && err.code === "unsupported_capability",
    );
    await assert.rejects(
      adapter.rewindSession({ session_id: sessionId, after_turn_id: null }, ctx),
      (err: unknown) => err instanceof AapError && err.code === "unsupported_capability",
    );
    const session = await adapter.getSession({ session_id: sessionId }, ctx);
    assert.equal(session.session.capabilities.rewind.available, false);
  });

  it("deletes through the CLI and removes the session from listings", async () => {
    const { adapter, cliCalls, cwd } = await setup();
    const sessionId = (await adapter.createSession({ cwd, title: "Delete me" }, ctx)).session.id;

    const result = await adapter.deleteSession({ session_id: sessionId }, ctx);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(cliCalls.cleanConversation, [sessionId]);

    const listed = await adapter.getSessions({}, ctx);
    assert.ok(!listed.sessions.some((session) => session.id === sessionId));
    await assert.rejects(
      adapter.getSession({ session_id: sessionId }, ctx),
      (err: unknown) => err instanceof AapError && err.code === "not_found",
    );
  });
});

describe("AgyAgentAdapter — hydration", () => {
  it("falls back to transcript.jsonl when session/load fails", async () => {
    const { adapter, fake, geminiDir } = await setup();
    fake.primary().on("session/load", () => {
      throw new FakeRpcError(-32603, "conversation is open in Antigravity");
    });

    const sessionId = "11111111-2222-3333-4444-555555555555";
    const appDir = path.join(geminiDir, "antigravity-cli");
    mkdirSync(path.join(appDir, "conversations"), { recursive: true });
    writeFileSync(path.join(appDir, "conversations", `${sessionId}.pb`), "");
    const logDir = path.join(appDir, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          content: "please refactor the adapter",
          created_at: "2026-12-01T10:00:00.000Z",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          content: "Done: the adapter is refactored.",
          created_at: "2026-12-01T10:00:05.000Z",
        }),
      ].join("\n"),
    );

    const listed = await adapter.getSessions({}, ctx);
    assert.ok(listed.sessions.some((session) => session.id === sessionId));

    const snapshot = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(snapshot.session.ext?.["agy/hydrated_from"], "transcript");
    assert.equal(snapshot.turns.length, 1);
    const items = snapshot.turns[0]!.items;
    assert.equal(items[0]!.type, "user");
    assert.equal(snapshot.load.state, "ready");
  });

  it("lists background task logs and artifacts as slots without piling them onto the timeline", async () => {
    const { adapter, fake, geminiDir } = await setup();
    fake.primary().on("session/load", () => {
      throw new FakeRpcError(-32603, "conversation is open in Antigravity");
    });

    const sessionId = "12121212-3434-5656-7878-909090909090";
    const appDir = path.join(geminiDir, "antigravity-cli");
    mkdirSync(path.join(appDir, "conversations"), { recursive: true });
    writeFileSync(path.join(appDir, "conversations", `${sessionId}.pb`), "");
    const logDir = path.join(appDir, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          content: "run the tests",
          created_at: "2026-12-01T10:00:00.000Z",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          content: "Done.",
          created_at: "2026-12-01T10:00:05.000Z",
        }),
      ].join("\n"),
    );
    const tasksDir = path.join(appDir, "brain", sessionId, ".system_generated", "tasks");
    mkdirSync(tasksDir, { recursive: true });
    writeFileSync(path.join(tasksDir, "task-1.log"), "command output\n");
    writeFileSync(path.join(appDir, "brain", sessionId, "report.md"), "# Report\n\nbody\n");

    const snapshot = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.ok(
      snapshot.slots.some((slot) => slot.id === "task:task-1" && slot.kind === "log"),
      "the log slot stays available in the slot panel",
    );
    assert.equal(
      snapshot.turns.some((turn) =>
        turn.items.some((item) => item.type === "slot_ref" && item.slot_id === "task:task-1"),
      ),
      false,
      "no slot_ref item points the timeline at the background log",
    );
    assert.ok(
      snapshot.slots.some((slot) => slot.id === "artifact:report.md" && slot.kind === "document"),
      "the artifact slot stays available in the slot panel",
    );
    assert.equal(
      snapshot.turns.some((turn) =>
        turn.items.some((item) => item.type === "slot_ref" && item.slot_id === "artifact:report.md"),
      ),
      false,
      "no slot_ref item piles an artifact onto the latest turn",
    );
  });
});

describe("AgyAgentAdapter — untitled conversations and placeholders", () => {
  /** A summaries DB with one row per conversation, as Antigravity writes it. */
  const writeSummaries = (geminiDir: string, rows: Array<{ id: string; step: number; preview?: string }>): void => {
    const dir = path.join(geminiDir, "antigravity");
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', preview text NOT NULL DEFAULT '',
        step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL, status text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '',
        project_id text NOT NULL DEFAULT '', agent_name text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '', nesting_depth integer NOT NULL DEFAULT 0,
        battle_id text NOT NULL DEFAULT '', winning_conversation_id text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT false, killed numeric NOT NULL DEFAULT false,
        last_user_input_time datetime NOT NULL, last_user_input_step_index integer NOT NULL DEFAULT -1,
        app_data_dir text NOT NULL DEFAULT '', raw_summary blob, group_id text NOT NULL DEFAULT ''
      );
    `);
    const insert = db.prepare(
      `INSERT INTO conversation_summaries
         (conversation_id, preview, step_count, last_modified_time, workspace_uris, last_user_input_time, app_data_dir)
       VALUES (?, ?, ?, '2026-12-01 09:00:00+00:00', '["file:///tmp"]', '2026-12-01 09:00:00+00:00', 'antigravity')`,
    );
    for (const row of rows) insert.run(row.id, row.preview ?? "", row.step);
    db.close();
  };

  it("skips a placeholder row and names an untitled conversation from its preview", async () => {
    const { adapter, geminiDir } = await setup();
    const placeholder = "11111111-2222-3333-4444-555555555555";
    const untitled = "66666666-7777-8888-9999-000000000000";
    writeSummaries(geminiDir, [
      { id: placeholder, step: 0 },
      { id: untitled, step: 12, preview: "看看 code 里有什么" },
    ]);
    // The untitled conversation ran, so its transcript is on disk.
    const logs = path.join(geminiDir, "brain", untitled, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(path.join(logs, "transcript.jsonl"), "");

    const listed = await adapter.getSessions({}, ctx);
    assert.equal(
      listed.sessions.some((item) => item.id === placeholder),
      false,
      "a summary Antigravity never used is not a session",
    );
    assert.equal(listed.sessions.find((item) => item.id === untitled)?.title, "看看 code 里有什么");
  });

  it("keeps the title a later listing found instead of falling back to the preview", async () => {
    const { adapter, fake, geminiDir } = await setup();
    const id = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    writeSummaries(geminiDir, [{ id, step: 3, preview: "Reply with the single word OK." }]);
    const logs = path.join(geminiDir, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(path.join(logs, "transcript.jsonl"), "");

    // The server names the conversation; the summaries DB alone only has the first message.
    fake.primary().sessionListEntries = [{ sessionId: id, title: "AA smoke antigravity" }];
    const first = await adapter.getSessions({}, ctx);
    assert.equal(first.sessions.find((item) => item.id === id)?.title, "AA smoke antigravity");

    // A refresh that sees only the summaries DB must not flip the sidebar back to the preview.
    fake.primary().sessionListEntries = [];
    const second = await adapter.getSessions({}, ctx);
    assert.equal(second.sessions.find((item) => item.id === id)?.title, "AA smoke antigravity");
  });

  it("skips a session whose conversation file has no replayable history", async () => {
    const { adapter, geminiDir } = await setup();
    const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    writeSummaries(geminiDir, [{ id, step: 0 }]);
    const convDir = path.join(geminiDir, "antigravity", "conversations");
    mkdirSync(convDir, { recursive: true });
    writeFileSync(path.join(convDir, `${id}.db`), "");

    const listed = await adapter.getSessions({}, ctx);
    assert.equal(
      listed.sessions.some((item) => item.id === id),
      false,
      "a conversation file with nothing to replay opens empty, so it is not listed",
    );
  });
});

describe("AgyAgentAdapter — conversations with no summary time", () => {
  it("uses the conversation file mtime instead of claiming the session was updated now", async () => {
    const { adapter, geminiDir } = await setup();
    const sessionId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    const appDir = path.join(geminiDir, "antigravity-cli");
    const convDir = path.join(appDir, "conversations");
    mkdirSync(convDir, { recursive: true });

    // A session created but never used: the summary row exists, but every time column is the Go zero value.
    const createSummariesDb = (dir: string): void => {
      mkdirSync(path.join(geminiDir, dir), { recursive: true });
      const db = new DatabaseSync(path.join(geminiDir, dir, "conversation_summaries.db"));
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', preview text NOT NULL DEFAULT '',
          step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL,
          workspace_uris text NOT NULL, status text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '',
          project_id text NOT NULL DEFAULT '', agent_name text NOT NULL DEFAULT '',
          parent_conversation_id text NOT NULL DEFAULT '', nesting_depth integer NOT NULL DEFAULT 0,
          battle_id text NOT NULL DEFAULT '', winning_conversation_id text NOT NULL DEFAULT '',
          not_fully_idle numeric NOT NULL DEFAULT false, killed numeric NOT NULL DEFAULT false,
          last_user_input_time datetime NOT NULL, last_user_input_step_index integer NOT NULL DEFAULT -1,
          app_data_dir text NOT NULL DEFAULT '', raw_summary blob, group_id text NOT NULL DEFAULT ''
        );
      `);
      db.prepare(
        `INSERT INTO conversation_summaries
           (conversation_id, last_modified_time, workspace_uris, last_user_input_time, app_data_dir)
         VALUES (?, '0001-01-01 00:00:00+00:00', '["file:///tmp"]', '0001-01-01 00:00:00+00:00', ?)`,
      ).run(sessionId, dir);
      db.close();
    };
    createSummariesDb("antigravity-cli");
    // Antigravity copies summary rows into the other app data dir, but not the conversation file itself.
    createSummariesDb("antigravity");

    const dbFile = path.join(convDir, `${sessionId}.db`);
    writeFileSync(dbFile, "");
    const mtime = new Date("2026-12-01T09:00:00.000Z");
    utimesSync(dbFile, mtime, mtime);
    // The turn it ran left a transcript; without one the session has nothing to replay and is not listed.
    const logs = path.join(geminiDir, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(path.join(logs, "transcript.jsonl"), "");

    const listed = await adapter.getSessions({}, ctx);
    const session = listed.sessions.find((item) => item.id === sessionId);
    assert.ok(session, "session should be listed");
    assert.equal(session.updated_at, mtime.toISOString());
  });

  it("infers the app data dir from a `.db` conversation file", async () => {
    const { geminiDir } = await setup();
    const sessionId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const convDir = path.join(geminiDir, "antigravity-cli", "conversations");
    mkdirSync(convDir, { recursive: true });
    writeFileSync(path.join(convDir, `${sessionId}.db`), "");

    assert.equal(inferSessionAppDataDir(geminiDir, sessionId), "antigravity-cli");
  });
});

describe("agy CLI text output", () => {
  it("parses tab-separated model lines as well as space-aligned ones", () => {
    const raw = [
      "Fetching available models...",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-neon-low\tGemini 4 Neon (Low)",
      "claude-sonnet-5-5-medium   Claude Sonnet 5.5 (Medium)",
    ].join("\n");

    assert.deepEqual(parseAgyModelsOutput(raw), [
      { modelId: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" },
      { modelId: "gemini-4-neon-low", displayName: "Gemini 4 Neon (Low)" },
      { modelId: "claude-sonnet-5-5-medium", displayName: "Claude Sonnet 5.5 (Medium)" },
    ]);
  });

  it("parses tab-separated agent lines", () => {
    const raw = "reviewer\tCode reviewer\nplain-id\n";

    assert.deepEqual(parseAgyAgentsOutput(raw), [
      { id: "reviewer", name: "Code reviewer", description: "Code reviewer" },
      { id: "plain-id", name: "plain-id" },
    ]);
  });
});

describe("AgyAgentAdapter — pre-session model catalog", () => {
  it("reads models from a probe session instead of the CLI and caches them", async () => {
    let cliModelCalls = 0;
    const { adapter, fake } = await setup({
      cli: {
        listModels: async () => {
          cliModelCalls += 1;
          return [{ modelId: "from-cli", displayName: "From CLI" }];
        },
      },
    });

    const res = await adapter.inspectContext({}, ctx);
    const model = res.selections.find((selection) => selection.id === "model");
    assert.ok(model, "pre-session selections should include the model picker");
    assert.deepEqual(
      model.options?.map((option) => option.value),
      ["gemini-3-pro", "claude-sonnet-5-5"],
    );
    assert.equal(cliModelCalls, 0, "the CLI must not be needed when the probe works");

    const probe = fake.peerFor("antigravity-catalog-probe");
    assert.equal(probe.requestsOf("session/new").length, 1);

    // Cached: a second inspect must neither probe again nor spawn another worker.
    await adapter.inspectContext({}, ctx);
    assert.equal(probe.requestsOf("session/new").length, 1);
    assert.equal(fake.peers.filter((peer) => peer.appDataDir === "antigravity-catalog-probe").length, 1);
  });

  it("reuses the catalog a real session reports, without a probe", async () => {
    const { adapter, fake, cwd } = await setup();

    await adapter.createSession({ cwd, title: "Real session" }, ctx);
    const res = await adapter.inspectContext({}, ctx);

    const model = res.selections.find((selection) => selection.id === "model");
    assert.ok(model, "a real session's catalog should feed the pre-session pickers");
    assert.deepEqual(
      model.options?.map((option) => option.value),
      ["gemini-3-pro", "claude-sonnet-5-5"],
    );
    assert.equal(
      fake.peers.some((peer) => peer.appDataDir === "antigravity-catalog-probe"),
      false,
      "no probe worker is needed once a real session reported the catalog",
    );
  });
});

describe("AgyAgentAdapter — catalog disk cache", () => {
  it("serves the last catalog after a restart without a probe or CLI call", async () => {
    const cacheRoot = mkdtempSync(path.join(os.tmpdir(), "agy-catalog-cache-"));
    const geminiDir = path.join(cacheRoot, "gemini");
    mkdirSync(geminiDir, { recursive: true });
    const digest = createHash("sha256").update(`${geminiDir}\u0000antigravity`).digest("hex").slice(0, 16);
    const cacheFile = path.join(os.tmpdir(), `aa-agy-model-catalog-${digest}.json`);
    writeFileSync(
      cacheFile,
      JSON.stringify({
        at: new Date().toISOString(),
        families: [
          {
            id: "gemini-4-neon",
            name: "Gemini 4 Neon",
            thoughtLevels: ["low", "medium", "high", "xhigh"],
            defaultThoughtLevel: "medium",
          },
        ],
      }),
    );
    cleanups.push(() => {
      rmSync(cacheFile, { force: true });
      rmSync(cacheRoot, { recursive: true, force: true });
    });

    let cliModelCalls = 0;
    const { adapter, fake } = await setup({
      adapter: { geminiDir },
      cli: {
        listModels: async () => {
          cliModelCalls += 1;
          return [];
        },
      },
    });

    const res = await adapter.inspectContext({}, ctx);
    const model = res.selections.find((selection) => selection.id === "model");
    assert.ok(model);
    assert.deepEqual(model.options?.map((option) => option.value), ["gemini-4-neon"]);
    assert.equal(cliModelCalls, 0);
    assert.equal(fake.peers.some((peer) => peer.appDataDir === "antigravity-catalog-probe"), false);
  });
});

describe("AgyAgentAdapter — single-session reload", () => {
  it("evicts only the target session and reloads fresh turns when idle, while rejecting busy sessions", async () => {
    const { adapter, fake, cwd } = await setup();
    const s1 = (await adapter.createSession({ cwd, title: "Reload target" }, ctx)).session.id;
    const s2 = (await adapter.createSession({ cwd, title: "Sibling session" }, ctx)).session.id;

    let release!: (value: unknown) => void;
    fake.primary().promptHandler = () => new Promise((resolve) => (release = resolve));
    await adapter.send({ session_id: s1, client_msg_id: "m-busy", parts: [textPart("working")] }, ctx);

    await assert.rejects(
      () => adapter.runSessionAction({ session_id: s1, action_id: "reload" }, ctx),
      (err: unknown) => (err as { code?: string })?.code === "busy",
    );

    release({ stopReason: "end_turn" });
    await waitFor(
      () => adapter.getSnapshot({ session_id: s1 }, ctx),
      (value: Snapshot) => value.session.status === "idle",
      "idle before reload",
    );

    let loadCount = 0;
    const peer = fake.primary();
    peer.on("session/load", async (params) => {
      loadCount += 1;
      const sid = String(params.sessionId);
      peer.notify("session/update", {
        sessionId: sid,
        update: { sessionUpdate: "user_message_chunk", messageId: "u-reloaded", content: { type: "text", text: "from disk" } },
      });
      peer.notify("session/update", {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", messageId: "a-reloaded", content: { type: "text", text: "fresh replay" } },
      });
      return {};
    });

    const beforeEpoch = (await adapter.getSnapshot({ session_id: s1 }, ctx)).epoch;
    const siblingEpoch = (await adapter.getSnapshot({ session_id: s2 }, ctx)).epoch;

    const reloaded = await adapter.runSessionAction({ session_id: s1, action_id: "reload" }, ctx);
    assert.equal(reloaded.session?.id, s1);
    assert.equal(loadCount, 1);

    const afterSnap = await adapter.getSnapshot({ session_id: s1 }, ctx);
    assert.notEqual(afterSnap.epoch, beforeEpoch);
    assert.equal(afterSnap.turns.length, 1);
    const msg = afterSnap.turns[0]!.items.find((it) => it.type === "message");
    assert.ok(msg && msg.type === "message");
    assert.deepEqual(msg.parts, [textPart("fresh replay")]);

    // Sibling session remains untouched.
    assert.equal((await adapter.getSnapshot({ session_id: s2 }, ctx)).epoch, siblingEpoch);
  });
});

describe("AgyAgentAdapter — Local Permissions presets & settings.json sync", () => {
  it("exposes Antigravity App's four Local Permissions starting from settings.json", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "agy-perm-init-"));
    const geminiDir = path.join(root, "gemini");
    const cwd = path.join(root, "cwd");
    mkdirSync(path.join(geminiDir, "antigravity-cli"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      path.join(geminiDir, "antigravity-cli", "settings.json"),
      JSON.stringify({ toolPermission: "always-proceed", editor: "code", verbosity: "high" }, null, 2),
    );

    const fake = new FakeAgy();
    const adapter = await AgyAgentAdapter.connect({
      geminiDir,
      defaultCwd: cwd,
      cliRunner: makeCli(),
      spawner: fake.spawner,
    });
    try {
      const inspected = await adapter.inspectContext({ cwd }, ctx);
      const modeSel = inspected.selections.find((s) => s.id === "mode");
      assert.equal(modeSel?.value, "turbo");
      assert.deepEqual(
        modeSel?.options?.map((o) => ({ value: o.value, label: o.label, description: o.description })),
        [
          { value: "request-review", label: "Request Review", description: "Every command requires approval." },
          { value: "default", label: "Default", description: "Ask before sensitive operations." },
          { value: "auto", label: "Auto", description: "Automatically decide if commands run." },
          { value: "turbo", label: "Turbo", description: "Run all commands without restrictions." },
        ],
      );

      const { session } = await adapter.createSession({ cwd, title: "From settings" }, ctx);
      assert.equal(session.selections.find((s) => s.id === "mode")?.value, "turbo");
    } finally {
      await adapter.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes settings.json, recycles idle workers without onExit, resumes cleanly, and auto-approves in Turbo", async () => {
    const exits: string[] = [];
    const { adapter, fake, geminiDir, cwd } = await setup({
      adapter: { onExit: (reason) => exits.push(reason) },
    });
    const settingsFile = path.join(geminiDir, "antigravity-cli", "settings.json");
    mkdirSync(path.dirname(settingsFile), { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ editor: "code", trustedWorkspaces: ["/tmp"] }, null, 2));

    const s1 = (await adapter.createSession({ cwd, title: "Perms" }, ctx)).session.id;
    assert.equal(fake.peers.length, 1);

    // Switch idle session to Turbo -> updates settings.json preserving unrelated keys, recycles & immediately respawns worker.
    const { selections: turboSelections } = await adapter.setSelections(
      { session_id: s1, values: { mode: "turbo" } },
      ctx,
    );
    assert.equal(turboSelections.find((s) => s.id === "mode")?.value, "turbo");
    assert.deepEqual(exits, [], "intentional settings recycle must not fire fatal onExit");
    assert.equal(fake.peers.length, 2, "recycled primary worker must respawn immediately instead of staying cold");
    const savedTurbo = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
    assert.equal(savedTurbo.toolPermission, "always-proceed");
    assert.equal(savedTurbo.enableTerminalSandbox, false);
    assert.equal(savedTurbo.allowNonWorkspaceAccess, true);
    assert.equal(savedTurbo.editor, "code");
    assert.deepEqual(savedTurbo.trustedWorkspaces, ["/tmp"]);

    // Sending a prompt resumes s1 on the already-respawned worker and auto-approves reverse permission requests in Turbo.
    let release!: (value: unknown) => void;
    const freshPeer = fake.peers[1]!;
    freshPeer.promptHandler = () => new Promise((resolve) => (release = resolve));
    await adapter.send({ session_id: s1, client_msg_id: "m-turbo", parts: [textPart("run")] }, ctx);
    assert.equal(freshPeer.requestsOf("session/resume").length, 1);
    await waitFor(
      () => typeof release === "function",
      (ready) => ready,
      "fresh worker received session/prompt",
    );

    const permOutcome = await freshPeer.requestFromAgent("session/request_permission", {
      sessionId: s1,
      title: "Run shell command",
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    });
    assert.deepEqual(permOutcome, { outcome: { outcome: "selected", optionId: "allow_once" } });

    // Switching down to Request Review while running defers worker recycle until idle, then writes request-review.
    await adapter.setSelections({ session_id: s1, values: { mode: "request-review" } }, ctx);
    const savedReview = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
    assert.equal(savedReview.toolPermission, "request-review");
    assert.equal(savedReview.enableTerminalSandbox, false);
    assert.equal(savedReview.agentMode, "");
    assert.equal(savedReview.allowNonWorkspaceAccess, false);
    assert.equal(savedReview.editor, "code");

    release({ stopReason: "end_turn" });
    await waitFor(
      () => adapter.getSnapshot({ session_id: s1 }, ctx),
      (snap: Snapshot) => snap.session.status === "idle",
      "idle after turbo turn",
    );
    assert.deepEqual(exits, [], "deferred recycle must not fire fatal onExit");
  });

  it("pre-warms existing secondary appDataDir on connect and keeps disk-only refreshes free of session/list RPCs", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "agy-prewarm-"));
    const geminiDir = path.join(root, "gemini");
    const cwd = path.join(root, "cwd");
    mkdirSync(path.join(geminiDir, "antigravity", "conversations"), { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const fake = new FakeAgy();
    const adapter = await AgyAgentAdapter.connect({
      geminiDir,
      defaultCwd: cwd,
      cliRunner: makeCli(),
      spawner: fake.spawner,
    });
    try {
      await waitFor(
        () => fake.peers.length,
        (n) => n === 2,
        "secondary antigravity worker pre-warmed on connect",
      );
      const primary = fake.peerFor("antigravity-cli");
      const secondary = fake.peerFor("antigravity");
      await waitFor(
        () => primary.requestsOf("session/list").length > 0 && secondary.requestsOf("session/list").length > 0,
        (ready) => ready,
        "both primary and secondary backends warmed via session/list",
      );

      const beforeCount = primary.requestsOf("session/list").length;
      await adapter.refreshSessionIndex(undefined, { includeServerList: false });
      assert.equal(
        primary.requestsOf("session/list").length,
        beforeCount,
        "disk-only refresh must never invoke session/list (breaks fs.watch feedback loop)",
      );
    } finally {
      await adapter.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("emits a live compaction notice during /compact, records token delta, and enriches summary from transcript CHECKPOINT", async () => {
    const { adapter, fake, geminiDir, cwd } = await setup();
    const s1 = (await adapter.createSession({ cwd, title: "Compact Live" }, ctx)).session.id;
    const peer = fake.peerFor("antigravity-cli");

    // Seed pre-compaction context usage.
    peer.notify("session/update", {
      sessionId: s1,
      update: { sessionUpdate: "usage_update", used: 145000, size: 1000000 },
    });

    let release!: (value: unknown) => void;
    peer.promptHandler = () => new Promise((resolve) => (release = resolve));

    await adapter.runCommand({ session_id: s1, command_id: "compact" }, ctx);

    // While compacting, the running turn must already have a compaction notice with explicit running status.
    const during = await adapter.getSnapshot({ session_id: s1 }, ctx);
    assert.equal(during.session.status, "running");
    const runningTurn = during.turns.at(-1);
    assert.ok(runningTurn);
    const runningNotice = runningTurn.items.find((it) => it.type === "notice" && it.kind === "compaction");
    assert.ok(runningNotice && runningNotice.type === "notice", "compaction notice should appear while /compact is running");
    assert.equal(runningNotice.ext?.["aap/status"], "running");
    assert.equal(runningNotice.ext?.["aap/compaction_trigger"], "manual");

    // Simulate Antigravity writing CHECKPOINT to transcript.jsonl, updating usage, and settling prompt.
    const transcriptFile = path.join(geminiDir, "antigravity-cli", "brain", s1, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(path.dirname(transcriptFile), { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: nowIso, content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>" }),
        JSON.stringify({
          step_index: 2,
          type: "CHECKPOINT",
          created_at: nowIso,
          content: "# Resuming from a compaction\n\n<summary>\n1. Task completed\n2. Ready for next prompt\n</summary>\n\n# Logs",
        }),
      ].join("\n") + "\n",
    );

    peer.notify("session/update", {
      sessionId: s1,
      update: { sessionUpdate: "usage_update", used: 18000, size: 1000000 },
    });
    release({ stopReason: "end_turn" });

    const finalSnap = await waitFor(
      () => adapter.getSnapshot({ session_id: s1 }, ctx),
      (snap: Snapshot) => {
        const notice = snap.turns.at(-1)?.items.find((it) => it.type === "notice" && it.kind === "compaction");
        return snap.session.status === "idle" && notice?.type === "notice" && Boolean(notice.detail);
      },
      "live compaction completed and enriched with transcript summary",
    );

    const completedTurn = finalSnap.turns.at(-1)!;
    assert.equal(completedTurn.status, "completed");
    const notice = completedTurn.items.find((it) => it.type === "notice" && it.kind === "compaction");
    assert.ok(notice && notice.type === "notice");
    assert.equal(notice.ext?.["aap/status"], "completed");
    assert.equal(notice.ext?.["aap/compaction_trigger"], "manual");
    assert.equal(notice.detail, "1. Task completed\n2. Ready for next prompt");
    assert.deepEqual(notice.ext?.["aa/compaction"], { tokens_before: 145000, tokens_after: 18000 });
  });

  it("detects live auto-compaction mid-turn from transcript.jsonl and usage_update without requiring reload", async () => {
    const { adapter, fake, geminiDir, cwd } = await setup();
    const s1 = (await adapter.createSession({ cwd, title: "Auto Compact Live" }, ctx)).session.id;
    const peer = fake.peerFor("antigravity-cli");

    peer.notify("session/update", {
      sessionId: s1,
      update: { sessionUpdate: "usage_update", used: 180000, size: 1000000 },
    });

    const transcriptFile = path.join(geminiDir, "antigravity-cli", "brain", s1, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(path.dirname(transcriptFile), { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      transcriptFile,
      JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: nowIso, content: "<USER_REQUEST>\nKeep going\n</USER_REQUEST>" }) + "\n",
    );

    let release!: (value: unknown) => void;
    peer.promptHandler = () => new Promise((resolve) => (release = resolve));

    await adapter.send({ session_id: s1, client_msg_id: "m_auto_1", parts: [{ type: "text", text: "Keep going" }] }, ctx);

    // Mid-turn auto-compaction writes CHECKPOINT to transcript.jsonl and emits a lower usage_update while turn is still running.
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: nowIso, content: "<USER_REQUEST>\nKeep going\n</USER_REQUEST>" }),
        JSON.stringify({
          step_index: 2,
          type: "CHECKPOINT",
          status: "DONE",
          created_at: nowIso,
          input_tokens: 5000,
          cache_read_tokens: 175000,
          content: "# Resuming from a compaction\n\n<summary>\nAuto-compacted live summary.\n</summary>",
        }),
      ].join("\n") + "\n",
    );
    peer.notify("session/update", {
      sessionId: s1,
      update: { sessionUpdate: "usage_update", used: 16000, size: 1000000 },
    });

    // Compaction notice must appear LIVE while the turn is STILL running (before prompt resolves!).
    const midTurnSnap = await waitFor(
      () => adapter.getSnapshot({ session_id: s1 }, ctx),
      (snap: Snapshot) => {
        const turn = snap.turns.at(-1);
        const notice = turn?.items.find((it) => it.type === "notice" && it.kind === "compaction");
        return turn?.status === "running" && notice?.type === "notice" && Boolean(notice.detail);
      },
      "live auto-compaction card injected mid-turn",
    );
    const liveNotice = midTurnSnap.turns.at(-1)!.items.find((it) => it.type === "notice" && it.kind === "compaction")!;
    assert.ok(liveNotice.type === "notice");
    assert.equal(liveNotice.ext?.["aap/status"], "completed");
    assert.equal(liveNotice.ext?.["aap/compaction_trigger"], "auto");
    assert.equal(liveNotice.detail, "Auto-compacted live summary.");
    assert.deepEqual(liveNotice.ext?.["aa/compaction"], { tokens_before: 180000, tokens_after: 16000 });

    peer.update(s1, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Resumed after compaction." } });
    release({ stopReason: "end_turn" });

    const doneSnap = await waitFor(
      () => adapter.getSnapshot({ session_id: s1 }, ctx),
      (snap: Snapshot) => snap.session.status === "idle",
      "turn completed after auto-compaction",
    );
    const allCompactions = doneSnap.turns.at(-1)!.items.filter((it) => it.type === "notice" && it.kind === "compaction");
    assert.equal(allCompactions.length, 1, "must not duplicate auto-compaction notice on turn finish");
  });

  it("handles steered /compact interrupt settlement and forward-compatible ACP compaction status events", async () => {
    const { adapter, fake, cwd } = await setup();
    const s1 = (await adapter.createSession({ cwd, title: "Steer & Forward Compat" }, ctx)).session.id;
    const peer = fake.peerFor("antigravity-cli");

    let releaseFirst!: (value: unknown) => void;
    let promptCalls = 0;
    peer.promptHandler = () => {
      promptCalls += 1;
      return new Promise((resolve) => {
        if (promptCalls === 1) releaseFirst = resolve;
      });
    };

    // 1) Steered /compact emits explicit running status and settles to cancelled on interrupt.
    await adapter.send({ session_id: s1, client_msg_id: "m1", parts: [{ type: "text", text: "Work" }] }, ctx);
    await adapter.send(
      { session_id: s1, client_msg_id: "m2", delivery: "steer", parts: [{ type: "text", text: "/compact" }] },
      ctx,
    );
    const duringSteer = await adapter.getSnapshot({ session_id: s1 }, ctx);
    const steerNotice = duringSteer.turns.at(-1)!.items.find((it) => it.type === "notice" && it.kind === "compaction");
    assert.ok(steerNotice && steerNotice.type === "notice");
    assert.equal(steerNotice.ext?.["aap/status"], "running");
    assert.equal(steerNotice.ext?.["aap/compaction_trigger"], "manual");

    await adapter.interrupt({ session_id: s1 }, ctx);
    const afterInterrupt = await adapter.getSnapshot({ session_id: s1 }, ctx);
    const cancelledNotice = afterInterrupt.turns.at(-1)!.items.find((it) => it.type === "notice" && it.kind === "compaction");
    assert.ok(cancelledNotice && cancelledNotice.type === "notice");
    assert.equal(cancelledNotice.ext?.["aap/status"], "cancelled");

    // 2) Forward-compatible ACP compaction event (running -> completed) updates in place.
    let releaseSecond!: (value: unknown) => void;
    peer.promptHandler = () => new Promise((resolve) => (releaseSecond = resolve));
    await adapter.send({ session_id: s1, client_msg_id: "m3", parts: [{ type: "text", text: "Next" }] }, ctx);
    peer.notify("session/update", {
      sessionId: s1,
      update: { sessionUpdate: "compaction", status: "running", trigger: "auto", tokensBefore: 200000 },
    });
    const whileCompact = await adapter.getSnapshot({ session_id: s1 }, ctx);
    const acpRunning = whileCompact.turns.at(-1)!.items.find((it) => it.type === "notice" && it.kind === "compaction");
    assert.ok(acpRunning && acpRunning.type === "notice");
    assert.equal(acpRunning.ext?.["aap/status"], "running");
    assert.equal(acpRunning.ext?.["aap/compaction_trigger"], "auto");

    peer.notify("session/update", {
      sessionId: s1,
      update: {
        sessionUpdate: "compaction",
        status: "completed",
        trigger: "auto",
        tokensBefore: 200000,
        tokensAfter: 14000,
        summary: "ACP live summary",
      },
    });
    releaseSecond({ stopReason: "end_turn" });
    releaseFirst({ stopReason: "cancelled" });

    const finalSnap = await waitFor(
      () => adapter.getSnapshot({ session_id: s1 }, ctx),
      (snap: Snapshot) => snap.session.status === "idle",
      "ACP compaction turn done",
    );
    const notices = finalSnap.turns.at(-1)!.items.filter((it) => it.type === "notice" && it.kind === "compaction");
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.type === "notice");
    assert.equal(notices[0]!.ext?.["aap/status"], "completed");
    assert.equal(notices[0]!.detail, "ACP live summary");
    assert.deepEqual(notices[0]!.ext?.["aa/compaction"], { tokens_before: 200000, tokens_after: 14000 });
  });

  it("splits replayed /compact turns on session/load and re-attaches CHECKPOINT compaction summaries from transcript", async () => {
    const { adapter, fake, geminiDir, cwd } = await setup();
    const sessionId = "replay-compact-session";
    const peer = fake.peerFor("antigravity-cli");
    const transcriptFile = path.join(geminiDir, "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(path.dirname(transcriptFile), { recursive: true });
    const ts = "2026-12-06T21:07:51Z";
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\nHello\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: ts, content: "Hi there" }),
        JSON.stringify({ step_index: 3, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>" }),
        JSON.stringify({
          step_index: 4,
          type: "CHECKPOINT",
          created_at: ts,
          content: "# Resuming from a compaction\n\n<summary>\nSummary of prior greeting.\n</summary>",
        }),
        JSON.stringify({ step_index: 5, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n？\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", created_at: ts, content: "Already compacted." }),
      ].join("\n") + "\n",
    );
    mkdirSync(path.join(geminiDir, "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(path.join(geminiDir, "antigravity-cli", "conversations", `${sessionId}.pb`), "stub");

    peer.sessionListEntries.push({
      sessionId,
      cwd,
      title: "Compacted chat",
      updatedAt: ts,
    });
    peer.on("session/load", () => {
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi there" } });
      // Real `agy acp` replays `/compact` followed immediately by the next user prompt with no CHECKPOINT event.
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "/compact" } });
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "？" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Already compacted." } });
      return { sessionId, cwd, title: "Compacted chat" };
    });

    const snap = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(snap.turns.length, 3, "replayed /compact must not fuse with the next user prompt");
    const compactTurn = snap.turns[1]!;
    const compactUser = compactTurn.items.find((it) => it.type === "user");
    assert.ok(compactUser && compactUser.type === "user");
    assert.equal(compactUser.parts[0]?.type === "text" ? compactUser.parts[0].text : "", "/compact");
    const compactNotice = compactTurn.items.find((it) => it.type === "notice" && it.kind === "compaction");
    assert.ok(compactNotice && compactNotice.type === "notice");
    assert.equal(compactNotice.detail, "Summary of prior greeting.");

    const followUpTurn = snap.turns[2]!;
    const followUpUser = followUpTurn.items.find((it) => it.type === "user");
    assert.ok(followUpUser && followUpUser.type === "user");
    assert.equal(followUpUser.parts[0]?.type === "text" ? followUpUser.parts[0].text : "", "？");
  });

  it("matches auto-compactions by chronological user text and never piles unmatched checkpoints onto the last turn", async () => {
    const { adapter, fake, geminiDir, cwd } = await setup();
    const sessionId = "replay-long-compactions";
    const peer = fake.peerFor("antigravity-cli");
    const transcriptFile = path.join(geminiDir, "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(path.dirname(transcriptFile), { recursive: true });
    const ts = "2026-12-06T21:44:00Z";
    writeFileSync(
      transcriptFile,
      [
        // Older turns outside session/load's replayed history (or rewound away) with checkpoints.
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\nOld archived prompt 1\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 2, type: "CHECKPOINT", created_at: ts, content: "<summary>Old checkpoint 1</summary>" }),
        JSON.stringify({ step_index: 3, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\nOld archived prompt 2\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 4, type: "CHECKPOINT", created_at: ts, content: "<summary>Old checkpoint 2</summary>" }),
        // Repeated short prompt "继续" before a non-compacted turn, then again before a compacted turn.
        JSON.stringify({ step_index: 10, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n继续\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 11, type: "PLANNER_RESPONSE", created_at: ts, content: "First continue" }),
        // Duplicate step_index edit of a queued prompt — must not shift indices or duplicate.
        JSON.stringify({ step_index: 12, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n看日志旧版\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 12, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n看日志新版\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 13, type: "PLANNER_RESPONSE", created_at: ts, content: "Checked logs" }),
        JSON.stringify({ step_index: 20, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n继续\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 21, type: "CHECKPOINT", created_at: ts, content: "<summary>Second continue compacted</summary>" }),
        // Prompt with @[mention] prefix that session/load omits from plain text.
        JSON.stringify({
          step_index: 30,
          type: "USER_INPUT",
          created_at: ts,
          content: "<USER_REQUEST>\n@[Repo#910:feat]合并 DSH 支持\n</USER_REQUEST>",
        }),
        JSON.stringify({ step_index: 31, type: "CHECKPOINT", created_at: ts, content: "<summary>DSH merge compacted</summary>" }),
        JSON.stringify({ step_index: 40, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n别让表格全屏了\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 41, type: "PLANNER_RESPONSE", created_at: ts, content: "Disabled fullscreen" }),
      ].join("\n") + "\n",
    );
    mkdirSync(path.join(geminiDir, "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(path.join(geminiDir, "antigravity-cli", "conversations", `${sessionId}.pb`), "stub");

    peer.sessionListEntries.push({ sessionId, cwd, title: "Long compacted chat", updatedAt: ts });
    peer.on("session/load", () => {
      // session/load replays only the active 5 turns (fewer than transcript.jsonl's USER_INPUT lines).
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "继续" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First continue" } });
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "看日志新版" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checked logs" } });
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "继续" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Second continue" } });
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "合并 DSH 支持" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Merging PR 910" } });
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "别让表格全屏了" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Disabled fullscreen" } });
      return { sessionId, cwd, title: "Long compacted chat" };
    });

    const snap = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(snap.turns.length, 5);
    const compactionsPerTurn = snap.turns.map((t) =>
      t.items
        .filter((it): it is Extract<typeof it, { type: "notice" }> => it.type === "notice" && it.kind === "compaction")
        .map((it) => it.detail),
    );
    assert.deepEqual(compactionsPerTurn, [
      [],
      [],
      ["Second continue compacted"],
      ["DSH merge compacted"],
      [],
    ]);
  });

  it("advertises elicitation capabilities and converts agy ask_question elicitation/create into interactive form with _other round-trip", async () => {
    const { adapter, fake, cwd } = await setup();
    const peer = fake.peerFor("antigravity-cli");
    const initCall = peer.requests.find((c) => c.method === "initialize");
    assert.ok(initCall);
    const caps = (initCall.params as { clientCapabilities?: { elicitation?: { form?: unknown; url?: unknown } } })
      ?.clientCapabilities;
    assert.ok(caps?.elicitation?.form, "initialize must advertise clientCapabilities.elicitation.form");
    assert.ok(caps?.elicitation?.url, "initialize must advertise clientCapabilities.elicitation.url");

    const created = await adapter.createSession({ agent: "antigravity", cwd }, ctx);
    const sid = created.session.id;

    // Trigger a live agy ask_question elicitation/create reverse request.
    const elicPromise = peer.requestFromAgent(
      "elicitation/create",
      {
        sessionId: sid,
        toolCallId: "call_ask_1",
        mode: "form",
        message: "The agent has 2 questions.",
        requestedSchema: {
          type: "object",
          properties: {
            q1: {
              type: "string",
              title: "Choose mode",
              oneOf: [
                { const: "1", title: "Fast" },
                { const: "2", title: "Safe" },
              ],
            },
            q1_other: {
              type: "string",
              title: "Other",
              description: "Optional free-form answer",
            },
            q2: {
              type: "array",
              title: "Pick targets",
              items: {
                anyOf: [
                  { const: "1", title: "Web" },
                  { const: "2", title: "Desktop" },
                ],
              },
            },
            q2_other: {
              type: "string",
              title: "Other",
              description: "Optional free-form answer",
            },
          },
        },
      },
    );

    const snap = await adapter.getSnapshot({ session_id: sid }, ctx);
    assert.equal(snap.interactions.length, 1);
    const inter = snap.interactions[0]!;
    assert.equal(inter.role, "question");
    assert.equal(inter.item_id, "call_ask_1");
    const formAct = inter.actions.find((a) => a.kind === "form");
    assert.ok(formAct && formAct.kind === "form");
    assert.deepEqual(formAct.fields.map((f) => f.id), ["q1", "q2"]);
    assert.equal(formAct.fields[0]?.input.type, "single_select");
    assert.equal(formAct.fields[1]?.input.type, "multi_select");

    await adapter.interact(
      {
        session_id: sid,
        interaction_id: inter.id,
        action_id: "accept",
        input: { q1: "Custom mode", q2: ["2", "iOS"] },
      },
      ctx,
    );

    const rpcResp = await elicPromise;
    assert.deepEqual(rpcResp, {
      action: "accept",
      content: {
        q1_other: "Custom mode",
        q2: ["2"],
        q2_other: "iOS",
      },
    });

    // URL-mode elicitation auto-closes when agy sends elicitation/complete notification
    const urlElicPromise = peer.requestFromAgent("elicitation/create", {
      sessionId: sid,
      elicitationId: "elic_url_agy_1",
      mode: "url",
      url: "https://example.com/oauth",
      message: "Authorize external account",
    });
    const urlSnap = await adapter.getSnapshot({ session_id: sid }, ctx);
    assert.equal(urlSnap.interactions.length, 1);
    assert.equal(urlSnap.interactions[0]?.role, "external_action");
    peer.notify("elicitation/complete", { elicitationId: "elic_url_agy_1" });
    assert.deepEqual(await urlElicPromise, { action: "accept" });
    assert.equal((await adapter.getSnapshot({ session_id: sid }, ctx)).interactions.length, 0);
  });
});

describe("AgyAgentAdapter — fast routing, lazy brain slots & subagent turn placement", () => {
  const createSummariesDb = (
    geminiDir: string,
    dir: string,
    rows: Array<{ id: string; appDataDir: string; title?: string; updatedAt: string; stepCount?: number }>,
    parents: Array<{ childId: string; parentId: string }> = [],
  ): void => {
    mkdirSync(path.join(geminiDir, dir), { recursive: true });
    const db = new DatabaseSync(path.join(geminiDir, dir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', preview text NOT NULL DEFAULT '',
        step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL, status text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '',
        project_id text NOT NULL DEFAULT '', agent_name text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '', nesting_depth integer NOT NULL DEFAULT 0,
        battle_id text NOT NULL DEFAULT '', winning_conversation_id text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT false, killed numeric NOT NULL DEFAULT false,
        last_user_input_time datetime NOT NULL, last_user_input_step_index integer NOT NULL DEFAULT -1,
        app_data_dir text NOT NULL DEFAULT '', raw_summary blob, group_id text NOT NULL DEFAULT ''
      );
      CREATE TABLE conversation_parents (
        conversation_id text PRIMARY KEY,
        parent_id text NOT NULL
      );
    `);
    const insertSummary = db.prepare(
      `INSERT INTO conversation_summaries
         (conversation_id, title, step_count, last_modified_time, workspace_uris, last_user_input_time, app_data_dir)
       VALUES (?, ?, ?, ?, '["file:///tmp"]', ?, ?)`,
    );
    for (const r of rows) {
      insertSummary.run(r.id, r.title ?? "", r.stepCount ?? 5, r.updatedAt, r.updatedAt, r.appDataDir);
    }
    const insertParent = db.prepare(`INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)`);
    for (const p of parents) {
      insertParent.run(p.childId, p.parentId);
    }
    db.close();
  };

  it("trusts the real conversation file directory over cross-dir synced summary copies and avoids wrong-worker session/load", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "agy-sync-dir-"));
    const geminiDir = path.join(root, "gemini");
    const cwd = path.join(root, "cwd");
    mkdirSync(cwd, { recursive: true });

    const cliSessionId = "9536194f-3fea-4e59-b901-0640f6e886fe";
    const appSessionId = "59640c02-71aa-404d-9b93-250abbdf716a";
    mkdirSync(path.join(geminiDir, "antigravity-cli", "conversations"), { recursive: true });
    mkdirSync(path.join(geminiDir, "antigravity", "conversations"), { recursive: true });
    writeFileSync(path.join(geminiDir, "antigravity-cli", "conversations", `${cliSessionId}.db`), "cli-db");
    writeFileSync(path.join(geminiDir, "antigravity", "conversations", `${appSessionId}.db`), "app-db");

    // Antigravity Desktop syncs CLI summaries into `antigravity/conversation_summaries.db` while
    // stamping `app_data_dir = "antigravity"`, blanking `title`, and writing a newer sync timestamp.
    createSummariesDb(geminiDir, "antigravity-cli", [
      { id: cliSessionId, appDataDir: "antigravity-cli", title: "CLI Chat Title", updatedAt: "2026-12-09 09:16:20+00:00" },
      { id: appSessionId, appDataDir: "antigravity", title: "Desktop Chat", updatedAt: "2026-12-09 08:31:11+00:00" },
    ]);
    createSummariesDb(geminiDir, "antigravity", [
      { id: cliSessionId, appDataDir: "antigravity", title: "", updatedAt: "2026-12-09 09:16:37+00:00" },
      { id: appSessionId, appDataDir: "antigravity", title: "Desktop Chat", updatedAt: "2026-12-09 08:31:18+00:00" },
    ]);

    const fake = new FakeAgy();
    const adapter = await AgyAgentAdapter.connect({
      geminiDir,
      defaultCwd: cwd,
      cliRunner: makeCli(),
      spawner: fake.spawner,
    });
    try {
      await waitFor(() => fake.peers.length, (n) => n === 2, "secondary worker pre-warmed");
      const cliPeer = fake.peerFor("antigravity-cli");
      const appPeer = fake.peerFor("antigravity");

      cliPeer.on("session/load", (p) => {
        cliPeer.update(String(p.sessionId), { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } });
        cliPeer.update(String(p.sessionId), { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
        return { cwd };
      });
      appPeer.on("session/load", () => {
        throw new FakeRpcError(-32603, "trajectory not found in antigravity store");
      });

      const listed = await adapter.getSessions({}, ctx);
      const cliListed = listed.sessions.find((s) => s.id === cliSessionId);
      assert.ok(cliListed);
      assert.equal(cliListed.ext?.["agy/app_data_dir"], "antigravity-cli");
      assert.equal(cliListed.title, "CLI Chat Title");

      const snap = await adapter.getSnapshot({ session_id: cliSessionId }, ctx);
      assert.equal(snap.session.ext?.["agy/app_data_dir"], "antigravity-cli");
      assert.equal(snap.turns.length, 1);
      assert.equal(appPeer.requestsOf("session/load").length, 0, "must never stall calling session/load on the wrong worker");
      assert.equal(cliPeer.requestsOf("session/load").length, 1);
    } finally {
      await adapter.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips session/load for orphaned summaries missing a conversation file on disk and hydrates from transcript immediately", async () => {
    const { adapter, fake, geminiDir } = await setup();
    const otherId = "11111111-1111-1111-1111-111111111111";
    const orphanId = "b2650ff0-ee1d-45da-b952-5c3c65770d0a";
    mkdirSync(path.join(geminiDir, "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(path.join(geminiDir, "antigravity-cli", "conversations", `${otherId}.db`), "real-db");
    createSummariesDb(geminiDir, "antigravity-cli", [
      { id: orphanId, appDataDir: "antigravity-cli", title: "Orphaned smoke", updatedAt: "2026-12-08 04:00:11+00:00" },
    ]);
    const logDir = path.join(geminiDir, "antigravity-cli", "brain", orphanId, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hello orphan" }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", response: "recovered from transcript" }),
      ].join("\n"),
    );

    const peer = fake.peerFor("antigravity-cli");
    await adapter.getSessions({}, ctx);
    const snap = await adapter.getSnapshot({ session_id: orphanId }, ctx);
    assert.equal(peer.requestsOf("session/load").length, 0, "must skip session/load when trajectory file is absent on disk");
    assert.equal(snap.session.ext?.["agy/hydrated_from"], "transcript");
    assert.equal(snap.turns.length, 1);
  });

  it("places subagent slot_refs in their actual parent turns before the final message, never piles unmatched subagents onto the last turn, and lazily hydrates slot bodies on getSlot", async () => {
    const { adapter, fake, geminiDir, cwd } = await setup();
    const sessionId = "cc243727-5e6f-45d8-99a4-1abe4195d09e";
    const childA = "306965e7-7434-42ff-9829-e5d7ea25c196";
    const childB = "aeee99b5-0015-4ebe-8465-bde869b6fbb9";
    const orphanChild = "deadbeef-0000-4000-8000-000000000001";
    const ts = "2026-12-05T13:52:21Z";

    mkdirSync(path.join(geminiDir, "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(path.join(geminiDir, "antigravity-cli", "conversations", `${sessionId}.db`), "stub");
    createSummariesDb(
      geminiDir,
      "antigravity-cli",
      [{ id: sessionId, appDataDir: "antigravity-cli", title: "Subagent placement", updatedAt: "2026-12-05 13:52:21+00:00" }],
      [
        { childId: childA, parentId: sessionId },
        { childId: childB, parentId: sessionId },
        { childId: orphanChild, parentId: sessionId },
      ],
    );

    const brainDir = path.join(geminiDir, "antigravity-cli", "brain", sessionId);
    mkdirSync(path.join(brainDir, ".system_generated", "logs"), { recursive: true });
    mkdirSync(path.join(brainDir, ".system_generated", "tasks"), { recursive: true });
    writeFileSync(path.join(brainDir, "plan.md"), "# Plan\n\nline 2\n");
    writeFileSync(path.join(brainDir, ".system_generated", "tasks", "task-1.log"), "build ok\n");

    const childALogDir = path.join(geminiDir, "antigravity-cli", "brain", childA, ".system_generated", "logs");
    mkdirSync(childALogDir, { recursive: true });
    writeFileSync(
      path.join(childALogDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "audit security", created_at: ts }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", response: "security looks solid", created_at: ts }),
      ].join("\n"),
    );

    writeFileSync(
      path.join(brainDir, ".system_generated", "logs", "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n先开始吧\n</USER_REQUEST>" }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: ts,
          tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Security Auditor\"", TypeName: "\"self\"" } }],
        }),
        JSON.stringify({ step_index: 3, type: "GENERIC", created_at: ts, content: `{"conversationId":"${childA}"}` }),
        JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", created_at: ts, response: "已启动安全审计。" }),
        JSON.stringify({ step_index: 5, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n继续下一步\n</USER_REQUEST>" }),
        JSON.stringify({
          step_index: 6,
          type: "PLANNER_RESPONSE",
          created_at: ts,
          tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Hub Engineer\"", TypeName: "\"self\"" } }],
        }),
        JSON.stringify({ step_index: 7, type: "GENERIC", created_at: ts, content: `{"conversationId":"${childB}"}` }),
        JSON.stringify({ step_index: 8, type: "PLANNER_RESPONSE", created_at: ts, response: "已启动 Hub 工程。" }),
        JSON.stringify({ step_index: 9, type: "USER_INPUT", created_at: ts, content: "<USER_REQUEST>\n检查最终进度\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", created_at: ts, response: "全部完成。" }),
      ].join("\n") + "\n",
    );

    const peer = fake.peerFor("antigravity-cli");
    peer.on("session/load", () => {
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "先开始吧" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已启动安全审计。" } });
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "继续下一步" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已启动 Hub 工程。" } });
      peer.update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "检查最终进度" } });
      peer.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "全部完成。" } });
      return { sessionId, cwd };
    });

    const snap = await adapter.getSnapshot({ session_id: sessionId }, ctx);
    assert.equal(snap.turns.length, 3);

    // Turn 1 has childA BEFORE its concluding message
    assert.deepEqual(
      snap.turns[0]!.items.map((it) => it.type),
      ["user", "slot_ref", "message"],
    );
    assert.equal(
      snap.turns[0]!.items[1]!.type === "slot_ref" ? snap.turns[0]!.items[1]!.slot_id : "",
      `subagent:${childA}`,
    );

    // Turn 2 has childB BEFORE its concluding message
    assert.deepEqual(
      snap.turns[1]!.items.map((it) => it.type),
      ["user", "slot_ref", "message"],
    );
    assert.equal(
      snap.turns[1]!.items[1]!.type === "slot_ref" ? snap.turns[1]!.items[1]!.slot_id : "",
      `subagent:${childB}`,
    );

    // Turn 3 (last turn) has ZERO stray subagents — neither childA/childB nor orphanChild
    assert.deepEqual(
      snap.turns[2]!.items.map((it) => it.type),
      ["user", "message"],
    );

    // Unmatched orphan remains in the slot panel without polluting the timeline
    assert.ok(snap.slots.some((s) => s.id === `subagent:${orphanChild}`));
    assert.equal(snap.slots.find((s) => s.id === `subagent:${childA}`)?.parent_turn_id, snap.turns[0]!.id);
    assert.equal(snap.slots.find((s) => s.id === `subagent:${childB}`)?.parent_turn_id, snap.turns[1]!.id);

    // Lazy getSlot hydrates document, log, and subagent bodies on demand while preserving parent_turn_id
    const docSlot = await adapter.getSlot({ session_id: sessionId, slot_id: "artifact:plan.md" }, ctx);
    assert.equal(docSlot.kind, "document");
    assert.equal(docSlot.content, "# Plan\n\nline 2\n");

    const logSlot = await adapter.getSlot({ session_id: sessionId, slot_id: "task:task-1" }, ctx);
    assert.equal(logSlot.kind, "log");
    assert.equal(logSlot.text, "build ok\n");

    const subSlot = await adapter.getSlot({ session_id: sessionId, slot_id: `subagent:${childA}` }, ctx);
    assert.equal(subSlot.kind, "timeline");
    assert.equal(subSlot.turns.length, 1);
    assert.equal(subSlot.slot.parent_turn_id, snap.turns[0]!.id);
  });

  it("createAppDataDir and setCreateAppDataDir route new sessions without hiding the other store", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "agy-create-dir-"));
    const cwd = path.join(tmp, "work");
    const geminiDir = path.join(tmp, "gemini");
    mkdirSync(cwd, { recursive: true });
    const existingCliId = "11111111-1111-4111-8111-111111111111";
    mkdirSync(path.join(geminiDir, "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(path.join(geminiDir, "antigravity-cli", "conversations", `${existingCliId}.db`), "cli-db");
    createSummariesDb(geminiDir, "antigravity-cli", [
      { id: existingCliId, appDataDir: "antigravity-cli", title: "Existing CLI chat", updatedAt: "2026-12-09 09:00:00+00:00" },
    ]);

    const fake = new FakeAgy();
    const adapter = await AgyAgentAdapter.connect({
      geminiDir,
      defaultCwd: cwd,
      createAppDataDir: DEFAULT_SECONDARY_APP_DATA_DIR,
      spawner: fake.spawner,
      cliRunner: makeCli(),
    });
    try {
      const ctx = { signal: new AbortController().signal };
      const { agents: initialAgents } = await adapter.getAgents({}, ctx);
      assert.equal(initialAgents[0]!.ext?.["agy/create_app_data_dir"], DEFAULT_SECONDARY_APP_DATA_DIR);
      assert.deepEqual(initialAgents[0]!.ext?.["agy/app_data_dirs"], ["antigravity-cli", DEFAULT_SECONDARY_APP_DATA_DIR]);

      const createdDesktop = await adapter.createSession({ cwd, title: "Desktop chat" }, ctx);
      assert.equal(createdDesktop.session.ext?.["agy/app_data_dir"], DEFAULT_SECONDARY_APP_DATA_DIR);
      assert.equal(createdDesktop.session.actions?.some((a) => a.id === "compact_db"), false);
      await assert.rejects(
        () => adapter.runSessionAction({ session_id: createdDesktop.session.id, action_id: "compact_db" }, ctx),
        /CLI app data directory \(antigravity-cli\)/,
      );
      const desktopPeer = fake.peerFor(DEFAULT_SECONDARY_APP_DATA_DIR);
      assert.ok(desktopPeer.requestsOf("session/new").length >= 1);
      desktopPeer.sessionListEntries.push({
        sessionId: createdDesktop.session.id,
        cwd,
        title: "Desktop chat",
      });

      // Existing CLI history remains listed and openable even while new sessions go to Desktop dir.
      const listed = await adapter.getSessions({}, ctx);
      const listedIds = new Set(listed.sessions.map((s) => s.id));
      assert.ok(listedIds.has(existingCliId));
      assert.ok(listedIds.has(createdDesktop.session.id));

      // Switching back to CLI takes effect immediately for the next session without restarting.
      adapter.setCreateAppDataDir("antigravity-cli");
      assert.equal(adapter.createAppDataDir, "antigravity-cli");
      const { agents: updatedAgents } = await adapter.getAgents({}, ctx);
      assert.equal(updatedAgents[0]!.ext?.["agy/create_app_data_dir"], "antigravity-cli");

      const cliPeer = fake.peerFor("antigravity-cli");
      cliPeer.on("session/new", (params) => ({
        sessionId: "cli-sess-2",
        cwd: params.cwd,
      }));
      const createdCli = await adapter.createSession({ cwd, title: "CLI chat" }, ctx);
      assert.equal(createdCli.session.id, "cli-sess-2");
      assert.equal(createdCli.session.ext?.["agy/app_data_dir"], "antigravity-cli");
      assert.equal(createdCli.session.actions?.some((a) => a.id === "compact_db"), true);
      assert.ok(cliPeer.requestsOf("session/new").length >= 1);
    } finally {
      await adapter.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("primaryAppDataDir=antigravity keeps antigravity-cli as secondary and gates compact_db on CLI dir", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "agy-primary-desktop-"));
    const cwd = path.join(tmp, "work");
    const geminiDir = path.join(tmp, "gemini");
    mkdirSync(cwd, { recursive: true });
    const fake = new FakeAgy();
    const adapter = await AgyAgentAdapter.connect({
      geminiDir,
      defaultCwd: cwd,
      primaryAppDataDir: DEFAULT_SECONDARY_APP_DATA_DIR,
      spawner: fake.spawner,
      cliRunner: makeCli(),
    });
    try {
      const ctx = { signal: new AbortController().signal };
      const { agents } = await adapter.getAgents({}, ctx);
      assert.deepEqual(agents[0]!.ext?.["agy/app_data_dirs"], [DEFAULT_SECONDARY_APP_DATA_DIR, "antigravity-cli"]);
      const created = await adapter.createSession({ cwd }, ctx);
      assert.equal(created.session.ext?.["agy/app_data_dir"], DEFAULT_SECONDARY_APP_DATA_DIR);
      assert.equal(created.session.actions?.some((a) => a.id === "compact_db"), false);
    } finally {
      await adapter.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("maps update_steps tool calls into the AAP todos checklist slot across live turns, session/load replay, and transcript fallback", async () => {
    const { adapter, fake, geminiDir, cwd } = await setup();
    const peer = fake.peerFor("antigravity-cli");

    // 1. Live turn update_steps (including replacement and failed/skipped statuses)
    const { session } = await adapter.createSession({ cwd }, ctx);
    peer.on("session/prompt", () => {
      peer.update(session.id, {
        sessionUpdate: "tool_call",
        toolCallId: "call_steps_1",
        name: "update_steps",
        title: "Run update_steps",
        kind: "other",
        status: "completed",
        rawInput: {
          steps: [
            { status: "done", title: "Inspect repo" },
            { status: "in_progress", title: "Wire checklist slot" },
            { status: "pending", title: "Run verification" },
          ],
        },
      });
      peer.update(session.id, {
        sessionUpdate: "tool_call",
        toolCallId: "call_steps_2",
        name: "update_steps",
        title: "Run update_steps",
        kind: "other",
        status: "completed",
        rawInput: {
          steps: [
            { status: "done", title: "Inspect repo" },
            { status: "done", title: "Wire checklist slot" },
            { status: "failed", title: "Run verification" },
            { status: "skipped", title: "Optional follow-up" },
          ],
        },
      });
      peer.update(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
      return { stopReason: "end_turn" };
    });

    await adapter.send({ session_id: session.id, client_msg_id: "msg-steps-1", parts: [{ type: "text", text: "do work" }], delivery: "auto" }, ctx);
    for (let i = 0; i < 40; i++) {
      const snap = await adapter.getSnapshot({ session_id: session.id, slot_kinds: ["checklist"] }, ctx);
      if (snap.session.status === "idle") break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const liveSnap = await adapter.getSnapshot({ session_id: session.id, slot_kinds: ["checklist"] }, ctx);
    const todoSummary = liveSnap.slots.find((s) => s.id === "todos");
    assert.ok(todoSummary, "expected todos checklist slot summary");
    assert.equal(todoSummary.kind, "checklist");
    assert.equal(todoSummary.summary, "2/4");
    assert.equal(todoSummary.ext?.["aap/checklist_done"], 2);
    assert.equal(todoSummary.ext?.["aap/checklist_total"], 4);
    assert.equal(todoSummary.ext?.["aap/checklist_failed"], true);

    const todoFull = await adapter.getSlot({ session_id: session.id, slot_id: "todos" }, ctx);
    assert.equal(todoFull.kind, "checklist");
    if (todoFull.kind === "checklist") {
      assert.deepEqual(
        todoFull.entries.map((e) => `${e.text}:${e.status}`),
        [
          "Inspect repo:completed",
          "Wire checklist slot:completed",
          "Run verification:failed",
          "Optional follow-up:skipped",
        ],
      );
    }

    // 2. Transcript fallback (where `args.steps` is stored as a JSON-encoded string on disk)
    const orphanId = "e2650ff0-ee1d-45da-b952-5c3c65770d99";
    mkdirSync(path.join(geminiDir, "antigravity-cli", "conversations"), { recursive: true });
    writeFileSync(path.join(geminiDir, "antigravity-cli", "conversations", "other-session.db"), "db");
    createSummariesDb(geminiDir, "antigravity-cli", [
      { id: orphanId, appDataDir: "antigravity-cli", title: "Transcript steps", updatedAt: "2026-12-09 10:00:00+00:00" },
    ]);
    const logDir = path.join(geminiDir, "antigravity-cli", "brain", orphanId, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "build todo" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "update_steps",
              args: {
                steps: JSON.stringify([
                  { status: "done", title: "Step A" },
                  { status: "in_progress", title: "Step B" },
                ]),
              },
            },
          ],
          response: "Working on Step B.",
        }),
      ].join("\n"),
    );

    await adapter.getSessions({}, ctx);
    const fallbackSnap = await adapter.getSnapshot({ session_id: orphanId, slot_kinds: ["checklist"] }, ctx);
    const fbTodo = fallbackSnap.slots.find((s) => s.id === "todos");
    assert.ok(fbTodo, "expected todos checklist slot from transcript fallback");
    assert.equal(fbTodo.summary, "1/2");
    assert.equal(fbTodo.ext?.["aap/checklist_active"], "Step B");
    const fbFull = await adapter.getSlot({ session_id: orphanId, slot_id: "todos" }, ctx);
    assert.equal(fbFull.kind, "checklist");
    if (fbFull.kind === "checklist") {
      assert.deepEqual(
        fbFull.entries.map((e) => `${e.text}:${e.status}`),
        ["Step A:completed", "Step B:in_progress"],
      );
    }
  });
});

describe("Antigravity active-branch history", () => {
  // Small length-delimited fields from the CortexStep, UserInput, Media and PlannerResponse descriptors.
  const field = (tag: number, value: string | Buffer) => {
    const data = Buffer.from(value);
    const key = tag * 8 + 2;
    assert.ok(data.length < 128);
    return Buffer.concat([Buffer.from([...(key < 128 ? [key] : [key % 128 + 128, key >> 7]), data.length]), data]);
  };
  const input = (text: string, image?: string) => field(19, Buffer.concat([
    ...(text ? [field(2, text)] : []),
    ...(image ? [field(9, Buffer.concat([field(1, "image/png"), field(5, image)]))] : []),
  ]));
  const createDb = (root: string, id: string, rows: [number, number, Buffer][], owner = id) => {
    const dir = path.join(root, "antigravity-cli", "conversations");
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, id + ".db"));
    try {
      db.exec("CREATE TABLE trajectory_meta(trajectory_id TEXT, cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, status INTEGER, step_payload BLOB)");
      db.prepare("INSERT INTO trajectory_meta VALUES('track', ?)").run(owner);
      for (const [idx, type, data] of rows) db.prepare("INSERT INTO steps VALUES(?, ?, 0, 3, ?)").run(idx, type, data);
    } finally { db.close(); }
  };

  it("publishes a read-only loading snapshot before delayed ACP, then a new epoch with adjacent prompts, media and errors", async () => {
    const { adapter, geminiDir, fake } = await setup();
    const id = "recent";
    const image = path.join(geminiDir, "sample.png");
    createDb(geminiDir, id, [
      [500, 14, input("one")], [501, 14, input("two", image)],
      [502, 14, input("", image)], [503, 15, field(20, field(1, "answer"))],
      [504, 17, field(24, field(3, field(2, "busy")))],
    ]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const peer = fake.primary();
    peer.on("session/load", async () => {
      await gate;
      for (const text of ["one", "two"]) peer.update(id, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
      for (const [idx, text] of [[503, "answer"], [504, "busy"]]) {
        peer.update(id, { sessionUpdate: "agent_message_chunk", messageId: "step-" + idx, content: { type: "text", text } });
      }
      return {};
    });
    const it = adapter.watchSession({ session_id: id, max_turns: 1 }, ctx)[Symbol.asyncIterator]();
    try {
      const first = (await it.next()).value;
      assert.equal(first.type, "snapshot");
      assert.equal(first.snapshot.load.state, "loading");
      assert.equal(first.snapshot.session.capabilities.send.available, false);
      assert.equal(first.snapshot.turns.length, 1);
      assert.equal(first.snapshot.turns[0].items[0].parts[0].path, image);
      assert.equal(first.snapshot.turns[0].items[1].parts[0].text, "answer");
      release();
      const ready = (await it.next()).value;
      assert.equal(ready.snapshot.load.state, "ready");
      assert.notEqual(ready.snapshot.epoch, first.snapshot.epoch);
      assert.ok(ready.snapshot.session.capabilities.send.available);
      const snap = await adapter.getSnapshot({ session_id: id }, ctx);
      assert.deepEqual(snap.turns.map(t => t.items.map(item => item.type)), [["user"], ["user"], ["user", "message", "notice"]]);
      const mixed = snap.turns[1]!.items[0]!;
      assert.ok(mixed.type === "user" && mixed.parts[1]?.type === "attachment");
      assert.equal(peer.requestsOf("session/load").length, 1);
    } finally { release(); await it.return?.(); }
  });

  it("skips a foreign or corrupted local database and never guesses a checklist from another trajectory", async () => {
    const { geminiDir } = await setup();
    const { acpReplayIndex, checklistArguments } = await import("../src/native/local-history.js");
    createDb(geminiDir, "foreign", [[500, 14, input("foreign")]], "someone-else");
    createDb(geminiDir, "broken", [[500, 14, Buffer.from([0x9a, 1, 88])]]);
    for (const id of ["foreign", "broken"]) assert.equal(acpReplayIndex(geminiDir, "antigravity-cli", id), undefined);
    const args = { steps: [{ title: "Check", status: "done" }] };
    const call = Buffer.concat([field(1, "call"), field(2, "update_steps"), field(3, JSON.stringify(args))]);
    createDb(geminiDir, "todos", [[501, 132, field(5, field(4, call))]]);
    const read = (track: string, id: string) => checklistArguments(geminiDir, "antigravity-cli", "todos", track, new Map([[501, id]]));
    assert.equal(read("wrong", "call"), undefined);
    assert.equal(read("track", "unrelated"), undefined);
    assert.deepEqual(read("track", "call")?.args, args);
  });

  it("keeps a large last turn intact and makes earlier turns available through the same epoch", async () => {
    const { adapter, fake, geminiDir } = await setup();
    const id = "big";
    createDb(geminiDir, id, [[0, 14, input("first")], [2, 14, input("last")]]);
    const large = "m".repeat(1024 * 1024);
    fake.primary().on("session/load", () => {
      for (const text of ["first", "last"]) {
        fake.primary().update(id, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
        fake.primary().update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text === "first" ? "old" : large } });
      }
      return {};
    });
    const it = adapter.watchSession({ session_id: id, max_turns: 12 }, ctx)[Symbol.asyncIterator]();
    try {
      const { snapshot } = (await it.next()).value;
      assert.equal(snapshot.load.state, "ready");
      assert.equal(snapshot.has_more, true);
      assert.equal(snapshot.turns.length, 1);
      assert.equal(snapshot.turns[0].items[1].parts[0].text.length, large.length);
      const page = await adapter.getTimeline({ session_id: id, epoch: snapshot.epoch, max_turns: 12, before_turn_seq: snapshot.turns[0].seq }, ctx);
      assert.equal(page.turns.length, 1);
      assert.equal(page.has_more, false);
    } finally { await it.return?.(); }
  });
});

it("offline transcript replay preserves image-only prompts, failed commands and exit codes", async () => {
  const { parseTranscriptJsonl } = await import("../src/store.js");
  const { pathToFileURL } = await import("node:url");
  const file = path.join(os.tmpdir(), "test image.png");
  const { turns } = parseTranscriptJsonl([
    { step_index: 0, type: "USER_INPUT", media: [{ mime_type: "image/png", uri: pathToFileURL(file).href }] },
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "false" } }] },
    { step_index: 2, type: "GENERIC", status: "ERROR", exit_code: 1, error: "failed", content: "out" },
  ].map(row => JSON.stringify(row)).join("\n"));
  const [user, command] = turns[0]!.items;
  assert.ok(user?.type === "user" && user.parts[0]?.type === "attachment" && user.parts[0].path === file);
  assert.ok(command?.type === "tool" && command.status === "failed");
  assert.deepEqual(command.output, { output: "out", exit_code: 1, error: "failed" });
});
