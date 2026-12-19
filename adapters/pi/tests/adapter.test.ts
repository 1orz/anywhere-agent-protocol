import assert from "node:assert/strict";
import { appendFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { AapError } from "@anywhere-labs/aap";

import {
  AA_EXT_PERM_PREFIX,
  AA_EXT_PLAN_PREFIX,
  AA_EXT_STATUS_EVENT,
  AA_EXT_STATUS_MODE,
} from "../src/aa-extension.js";
import { PiAgentAdapter, inspectPiLocalAuth, type PiWorkerSpawnRequest } from "../src/adapter.js";
import type { PiRpcTransport } from "../src/rpc-worker.js";
import { createEmptyPiSessionFile } from "../src/store.js";
import type {
  PiExtensionUiRequest,
  PiExtensionUiResponse,
  PiModel,
  PiRpcEvent,
} from "../src/types.js";

const VISION_MODEL: PiModel = {
  id: "claude-sonnet-4-5",
  name: "Claude Sonnet 4.5",
  provider: "anthropic",
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 200_000,
};

const TEXT_ONLY_MODEL: PiModel = {
  id: "deepseek-reasoner",
  name: "DeepSeek Reasoner",
  provider: "deepseek",
  reasoning: true,
  input: ["text"],
  contextWindow: 128_000,
};

class FakePiRpcTransport implements PiRpcTransport {
  readonly commands: Array<{ type: string; payload: Record<string, unknown> }> = [];
  readonly uiResponses: PiExtensionUiResponse[] = [];
  private readonly eventListeners = new Set<(ev: PiRpcEvent) => void>();
  private readonly uiListeners = new Set<(req: PiExtensionUiRequest) => void>();
  private readonly exitListeners = new Set<(reason: string) => void>();
  closed = false;

  model: PiModel = VISION_MODEL;
  thinkingLevel = "high";
  autoCompaction = true;
  sessionFile?: string;
  sessionName?: string;
  customCommandHandler?: (type: string, payload: Record<string, unknown>, self: FakePiRpcTransport) => Promise<unknown> | unknown;

  constructor(readonly spawnReq: PiWorkerSpawnRequest) {
    const idx = spawnReq.args.indexOf("--session");
    if (idx !== -1) this.sessionFile = spawnReq.args[idx + 1];
  }

  emitEvent(ev: PiRpcEvent): void {
    for (const cb of [...this.eventListeners]) cb(ev);
  }

  emitUi(req: PiExtensionUiRequest): void {
    for (const cb of [...this.uiListeners]) cb(req);
  }

  async command<T = unknown>(type: string, payload: Record<string, unknown> = {}): Promise<T> {
    this.commands.push({ type, payload });
    if (this.customCommandHandler) {
      const handled = await this.customCommandHandler(type, payload, this);
      if (handled !== undefined) return handled as T;
    }

    switch (type) {
      case "get_state":
        return {
          model: this.model,
          thinkingLevel: this.thinkingLevel,
          isStreaming: false,
          isCompacting: false,
          autoCompactionEnabled: this.autoCompaction,
          sessionId: "fake",
          sessionFile: this.sessionFile,
          sessionName: this.sessionName,
        } as T;
      case "get_available_models":
        return { models: [VISION_MODEL, TEXT_ONLY_MODEL] } as T;
      case "get_available_thinking_levels":
        return {
          levels:
            this.model.id === "claude-sonnet-4-5"
              ? ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
              : ["off", "low", "high"],
        } as T;
      case "get_commands":
        return {
          commands: [
            { name: "__aa_set_mode", description: "internal", source: "extension" },
            { name: "review-pr", description: "Review PR", source: "prompt", sourceInfo: { scope: "project", path: "/repo/.pi/prompts/review-pr.md" } },
            { name: "skill:tdd", description: "TDD skill", source: "skill", sourceInfo: { scope: "user" } },
          ],
        } as T;
      case "get_session_stats":
        return {
          tokens: { input: 2400, output: 300, cacheRead: 100, cacheWrite: 0, total: 2800 },
          cost: 0.042,
          contextUsage: { tokens: 2800, contextWindow: this.model.contextWindow, percent: 1.4 },
        } as T;
      case "set_model": {
        const wanted =
          payload.provider === TEXT_ONLY_MODEL.provider && payload.modelId === TEXT_ONLY_MODEL.id
            ? TEXT_ONLY_MODEL
            : VISION_MODEL;
        this.model = wanted;
        return wanted as T;
      }
      case "set_thinking_level":
        this.thinkingLevel = String(payload.level ?? "medium");
        return undefined as T;
      case "set_auto_compaction":
        this.autoCompaction = Boolean(payload.enabled);
        return undefined as T;
      case "set_session_name":
        this.sessionName = String(payload.name ?? "");
        return undefined as T;
      case "prompt": {
        const msg = String(payload.message ?? "");
        if (msg.startsWith("/__aa_set_mode ")) {
          const mode = msg.slice("/__aa_set_mode ".length).trim();
          this.emitUi({
            type: "extension_ui_request",
            id: "mode-1",
            method: "setStatus",
            statusKey: AA_EXT_STATUS_MODE,
            statusText: mode,
          });
          return { disposition: "handled" } as T;
        }
        return { disposition: "started" } as T;
      }
      case "steer":
        return { disposition: "queued" } as T;
      case "clear_queue":
        return { steering: [], followUp: [] } as T;
      case "abort":
      case "abort_retry":
      case "abort_bash":
        return undefined as T;
      case "compact": {
        this.emitEvent({ type: "compaction_start", reason: "manual" });
        const result = {
          summary: "Compacted summary",
          firstKeptEntryId: "e1",
          tokensBefore: 80_000,
          estimatedTokensAfter: 12_000,
        };
        this.emitEvent({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
        return result as T;
      }
      case "bash": {
        this.emitEvent({ type: "bash_execution_update", delta: "hello world\n" });
        return { output: "hello world\n", exitCode: 0, cancelled: false, truncated: false } as T;
      }
      case "export_html":
        return { path: "/tmp/session-export.html" } as T;
      default:
        return undefined as T;
    }
  }

  sendExtensionUiResponse(response: PiExtensionUiResponse): void {
    this.uiResponses.push(response);
  }

  onEvent(handler: (event: PiRpcEvent) => void): () => void {
    this.eventListeners.add(handler);
    return () => this.eventListeners.delete(handler);
  }

  onExtensionUiRequest(handler: (req: PiExtensionUiRequest) => void): () => void {
    this.uiListeners.add(handler);
    return () => this.uiListeners.delete(handler);
  }

  onExit(handler: (reason: string) => void): () => void {
    this.exitListeners.add(handler);
    return () => this.exitListeners.delete(handler);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe("PiAgentAdapter", () => {
  it("lists and hydrates on-disk JSONL sessions with zero worker spawns", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-adapter-zero-"));
    try {
      const agentDir = path.join(tmp, ".pi", "agent");
      const cwd = path.join(tmp, "repo");
      mkdirSync(cwd, { recursive: true });
      const created = createEmptyPiSessionFile({ cwd, agentDir, sessionId: "s-disk", title: "Disk Session" });
      appendFileSync(
        created.filePath,
        `${JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:01Z", message: { role: "user", content: "Hi disk" } })}\n` +
          `${JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-01T10:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "Hello back" }] } })}\n`,
        "utf8",
      );

      let spawned = 0;
      const adapter = await PiAgentAdapter.connect({
        agentDir,
        defaultCwd: cwd,
        workerFactory: (req) => {
          spawned += 1;
          return new FakePiRpcTransport(req);
        },
      });

      const listed = await adapter.getSessions({}, {});
      assert.equal(listed.sessions.length, 1);
      assert.equal(listed.sessions[0]!.title, "Disk Session");
      assert.equal(spawned, 0);

      const snap = await adapter.getSnapshot({ session_id: "s-disk" }, {});
      assert.equal(snap.load.state, "ready");
      assert.equal(snap.turns.length, 1);
      assert.equal(spawned, 0);

      // Zero-process rename, fork, and rewind!
      await adapter.renameSession({ session_id: "s-disk", title: "Updated Title" }, {});
      assert.equal((await adapter.getSession({ session_id: "s-disk" }, {})).session.title, "Updated Title");
      assert.equal(spawned, 0);

      const forked = await adapter.forkSession({ session_id: "s-disk", upto_turn_id: snap.turns[0]!.id }, {});
      assert.equal(forked.session.forked_from?.session_id, "s-disk");
      assert.equal(spawned, 0);

      await assert.rejects(
        () => adapter.rewindSession({ session_id: "s-disk", after_turn_id: null, mode: "files" }, {}),
        (err: unknown) => err instanceof AapError && err.code === "unsupported_capability",
      );

      const rewound = await adapter.rewindSession({ session_id: "s-disk", after_turn_id: null }, {});
      assert.ok(rewound.epoch);
      assert.equal((await adapter.getSnapshot({ session_id: "s-disk" }, {})).turns.length, 0);
      assert.equal(spawned, 0);

      await adapter.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reapplies empty-session settings before the first prompt, including after idle eviction", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pi-empty-"));
    const workers: FakePiRpcTransport[] = [];
    const adapter = await PiAgentAdapter.connect({
      agentDir: dir, defaultCwd: dir, workerIdleTtlMs: 25,
      workerFactory(req) {
        const worker = new FakePiRpcTransport(req);
        workers.push(worker);
        return worker;
      },
    });
    t.after(async () => { await adapter.close(); rmSync(dir, { recursive: true, force: true }); });
    const first = await adapter.createSession({ selections: { thinking: "low", auto_compaction: false } }, {});
    assert.equal(workers.length, 0);
    await adapter.send({ session_id: first.session.id, client_msg_id: "first", parts: [{ type: "text", text: "a" }] }, {});
    assert.deepEqual(workers[0]!.commands.map(c => c.type).filter(c => c.startsWith("set_") || c === "prompt"),
      ["set_thinking_level", "set_auto_compaction", "prompt"]);
    workers[0]!.emitEvent({ type: "agent_settled", aborted: false });

    const second = await adapter.createSession({ selections: {
      thinking: "low", auto_compaction: false, model: "deepseek/deepseek-reasoner",
    } }, {});
    const initial = workers.at(-1)!;
    assert.equal(initial.commands.filter(c => c.type === "set_model").length, 1);
    for (let i = 0; i < 100 && !initial.closed; i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(initial.closed);
    await adapter.send({ session_id: second.session.id, client_msg_id: "second", parts: [{ type: "text", text: "b" }] }, {});
    const restarted = workers.at(-1)!;
    assert.notEqual(initial, restarted);
    assert.deepEqual(restarted.commands.map(c => c.type).filter(c => c.startsWith("set_") || c === "prompt"),
      ["set_model", "set_thinking_level", "set_auto_compaction", "prompt"]);
    assert.equal(restarted.model.id, TEXT_ONLY_MODEL.id);
    assert.equal(restarted.thinkingLevel, "low");
    assert.equal(restarted.autoCompaction, false);
  });

  it("keeps the selected model, thinking and compaction across zero-turn rewind, clears usage and retries startup safely", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pi-rewind-"));
    const { filePath, sessionId: session_id } = createEmptyPiSessionFile({ cwd: dir, agentDir: dir });
    appendFileSync(filePath, [
      { type: "message", id: "u1", parentId: null, message: { role: "user", content: "test" } },
      { type: "message", id: "a1", parentId: "u1", message: {
        role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input: 123, output: 12 },
      } },
    ].map(e => JSON.stringify({ ...e, timestamp: new Date().toISOString() }) + "\n").join(""));
    const workers: FakePiRpcTransport[] = [];
    const adapter = await PiAgentAdapter.connect({
      agentDir: dir, defaultCwd: dir, workerFactory(req) {
        const worker = new FakePiRpcTransport(req);
        workers.push(worker);
        if (workers.length === 2) worker.customCommandHandler = type => {
          if (type === "set_model") throw new Error("model unavailable");
        };
        return worker;
      },
    });
    t.after(async () => { await adapter.close(); rmSync(dir, { recursive: true, force: true }); });
    assert.equal((await adapter.getSnapshot({ session_id }, {})).session.usage?.input_tokens, 123);
    await adapter.setSelections({ session_id, values: {
      thinking: "low", model: "deepseek/deepseek-reasoner", auto_compaction: false,
    } }, {});
    await adapter.rewindSession({ session_id, after_turn_id: null }, {});
    const reset = await adapter.getSnapshot({ session_id }, {});
    assert.equal(reset.turns.length, 0);
    assert.equal(reset.session.usage, undefined);
    const send = () => adapter.send({ session_id, client_msg_id: "retry", parts: [{ type: "text", text: "again" }] }, {});
    await assert.rejects(send(), /model unavailable/);
    assert.equal(workers[1]!.closed, true);
    assert.ok(!workers[1]!.commands.some(c => c.type === "prompt"));
    await send();
    assert.equal(workers[2]!.model.id, TEXT_ONLY_MODEL.id);
    assert.equal(workers[2]!.thinkingLevel, "low");
    assert.equal(workers[2]!.autoCompaction, false);
    assert.equal((await adapter.getSession({ session_id }, {})).session.usage, undefined);
    const marker = JSON.parse(readFileSync(filePath, "utf8").trim().split("\n").at(-1)!);
    appendFileSync(filePath, [
      { type: "message", id: "u2", parentId: marker.id, message: { role: "user", content: "again" } },
      { type: "message", id: "a2", parentId: "u2", message: {
        role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input: 32, output: 1 },
      } },
    ].map(e => JSON.stringify({ ...e, timestamp: new Date().toISOString() }) + "\n").join(""));
    workers[2]!.emitEvent({ type: "agent_settled", aborted: false });
    assert.equal((await adapter.getSession({ session_id }, {})).session.usage?.input_tokens, 32);
  });

  it("derives thinking per draft model from both the live probe and the cached picker without another worker", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pi-draft-"));
    const plain = { ...TEXT_ONLY_MODEL, id: "mini", reasoning: false };
    let probes = 0;
    const live = await PiAgentAdapter.connect({
      agentDir: dir, defaultCwd: dir,
      workerFactory(req) {
        probes++;
        const worker = new FakePiRpcTransport(req);
        worker.model = plain;
        worker.thinkingLevel = "off";
        worker.customCommandHandler = (type, payload) => {
          if (type === "get_available_models") return { models: [plain, VISION_MODEL] };
          if (type === "get_available_thinking_levels" && worker.model === plain) return { levels: ["off"] };
          if (type === "set_model" && payload.modelId === plain.id) return worker.model = plain;
        };
        return worker;
      },
    });
    const baseline = await live.inspectContext({}, {});
    const cached = await PiAgentAdapter.connect({
      agentDir: dir, defaultCwd: dir, initialCatalog: { selections: baseline.selections },
      workerFactory() { throw new Error("unexpected worker"); },
    });
    t.after(async () => { await cached.close(); await live.close(); rmSync(dir, { recursive: true, force: true }); });
    const model = "anthropic/claude-sonnet-4-5";
    for (const adapter of [live, cached]) {
      const draft = await adapter.inspectContext({ draft_selections: { model, thinking: "high", mode: "plan", auto_compaction: false } }, {});
      assert.deepEqual(draft.selections.map(s => s.value), [model, "high", "plan", false]);
      assert.equal(draft.capabilities.input_image.available, true);
      assert.equal(draft.selections.find(s => s.id === "thinking")?.disabled, false);
      const initial = await adapter.inspectContext({}, {});
      assert.deepEqual(initial.selections.map(s => s.value), ["deepseek/mini", "off", "full-access", true]);
      assert.equal(initial.selections.find(s => s.id === "thinking")?.disabled, true);
    }
    assert.equal(probes, 1);
    const { session } = await live.createSession({ selections: { model, thinking: "max" } }, {});
    assert.equal(session.selections.find(s => s.id === "thinking")?.value, "max");
    const back = await live.setSelections({ session_id: session.id, values: { model: "deepseek/mini" } }, {});
    assert.deepEqual(back.selections.find(s => s.id === "thinking")?.options?.map(o => o.value), ["off"]);
  });

  it("handles live streaming, dynamic input_image + xhigh/max thinking, permissions, plan review, compaction, steer/queue, !bash, and extension events", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-adapter-live-"));
    try {
      const agentDir = path.join(tmp, ".pi", "agent");
      const cwd = path.join(tmp, "repo");
      mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }), "utf8");

      const workers: FakePiRpcTransport[] = [];
      const adapter = await PiAgentAdapter.connect({
        agentDir,
        defaultCwd: cwd,
        workerIdleTtlMs: 0,
        workerFactory: (req) => {
          const w = new FakePiRpcTransport(req);
          workers.push(w);
          return w;
        },
      });

      // Auth check reports authenticated
      const agents = await adapter.getAgents({}, {});
      assert.equal(agents.agents[0]?.auth.status, "authenticated");
      assert.equal(agents.agents[0]?.auth.account_label, "anthropic");

      // Create session -> untrusted .pi/extensions triggers non-blocking project trust interaction
      const created = await adapter.createSession({ cwd, title: "Live Test", client_request_id: "req-create-1" }, {});
      // Idempotent retry reuses same session
      const retry = await adapter.createSession({ cwd, title: "Live Test", client_request_id: "req-create-1" }, {});
      assert.equal(retry.session.id, created.session.id);

      const snap0 = await adapter.getSnapshot({ session_id: created.session.id }, {});
      const trustInt = snap0.interactions.find((i) => i.ext?.["pi/project_trust"] === true);
      assert.ok(trustInt);
      assert.equal(trustInt.blocking, false);

      // Trust & save resolves interaction and passes --approve to next spawned worker
      await adapter.interact({ session_id: created.session.id, interaction_id: trustInt.id, action_id: "trust_always" }, {});

      // Switch model to text-only DeepSeek -> input_image dynamically becomes unavailable
      const sel1 = await adapter.setSelections(
        { session_id: created.session.id, values: { model: "deepseek/deepseek-reasoner" } },
        {},
      );
      assert.ok(workers.length >= 1);
      const worker = workers[workers.length - 1]!;
      assert.ok(worker.spawnReq.args.includes("--approve"));
      assert.equal((await adapter.getSession({ session_id: created.session.id }, {})).session.capabilities.input_image.available, false);
      assert.equal((await adapter.getSession({ session_id: created.session.id }, {})).session.capabilities.input_image.reason, "model_no_vision");
      assert.ok(sel1.selections.some((s) => s.id === "thinking"));

      // Switch back to Claude Sonnet -> xhigh & max thinking levels exposed, vision enabled
      const sel2 = await adapter.setSelections(
        { session_id: created.session.id, values: { model: "anthropic/claude-sonnet-4-5", thinking: "xhigh", mode: "ask" } },
        {},
      );
      const thinkingSel = sel2.selections.find((s) => s.id === "thinking");
      assert.ok(thinkingSel?.options?.some((o) => o.value === "xhigh"));
      assert.ok(thinkingSel?.options?.some((o) => o.value === "max"));
      assert.equal((await adapter.getSession({ session_id: created.session.id }, {})).session.capabilities.input_image.available, true);
      // Internal __aa_ commands are filtered from public commands list
      const cmds = (await adapter.getCommands({ session_id: created.session.id }, {})).commands;
      assert.equal(cmds.some((c) => c.name.startsWith("__aa_")), false);
      assert.ok(cmds.some((c) => c.name === "compact" && c.execution === "action"));
      assert.ok(cmds.some((c) => c.name === "review-pr" && c.source === "project"));
      assert.ok(cmds.some((c) => c.name === "skill:tdd" && c.source === "skill"));

      // Send a prompt -> live stream thinking + text + tool + permission + plan review + subagent event
      const sent = await adapter.send(
        { session_id: created.session.id, client_msg_id: "m1", parts: [{ type: "text", text: "Fix bug" }] },
        {},
      );
      assert.equal(sent.outcome, "started");

      // While running: queue a message and steer another
      const queued = await adapter.send(
        { session_id: created.session.id, client_msg_id: "m-q", parts: [{ type: "text", text: "Queued follow-up" }], delivery: "queue" },
        {},
      );
      assert.equal(queued.outcome, "queued");
      if (queued.outcome === "queued") {
        await adapter.cancelQueued({ session_id: created.session.id, queue_id: queued.queue_id }, {});
      }

      const steered = await adapter.send(
        { session_id: created.session.id, client_msg_id: "m-steer", parts: [{ type: "text", text: "Also add tests" }], delivery: "steer" },
        {},
      );
      assert.equal(steered.outcome, "steered");
      assert.ok(worker.commands.some((c) => c.type === "steer"));

      // Emit streaming deltas + tool call + permission dialog + plan review + subagent event
      worker.emitEvent({ type: "message_start", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5" } });
      worker.emitEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Analyzing..." } });
      worker.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Working on it." } });
      worker.emitEvent({ type: "tool_execution_start", toolCallId: "tc_1", toolName: "bash", args: { command: "echo ok" } });

      // Permission prompt from embedded AA extension
      worker.emitUi({
        type: "extension_ui_request",
        id: "perm-req-1",
        method: "select",
        title: `${AA_EXT_PERM_PREFIX}${JSON.stringify({ toolCallId: "tc_1", toolName: "bash", input: { command: "echo ok" } })}`,
        options: ["allow_once", "allow_tool", "deny"],
      });
      const snapPerm = await adapter.getSnapshot({ session_id: created.session.id }, {});
      const permInt = snapPerm.interactions.find((i) => i.role === "permission" && i.blocking);
      assert.ok(permInt);
      assert.equal(snapPerm.session.status, "waiting_interaction");
      await adapter.interact({ session_id: created.session.id, interaction_id: permInt.id, action_id: "allow_once" }, {});
      assert.deepEqual(worker.uiResponses.at(-1), { type: "extension_ui_response", id: "perm-req-1", value: "allow_once" });

      // Plan review dialog from embedded AA extension
      worker.emitUi({
        type: "extension_ui_request",
        id: "plan-req-1",
        method: "input",
        title: `${AA_EXT_PLAN_PREFIX}${JSON.stringify({ toolCallId: "tc_plan" })}`,
        placeholder: "# Plan\n\n1. Step one",
      });
      const snapPlan = await adapter.getSnapshot({ session_id: created.session.id }, {});
      const planInt = snapPlan.interactions.find((i) => i.role === "plan_review");
      assert.ok(planInt);
      const planSlot = await adapter.getSlot({ session_id: created.session.id, slot_id: "plan_review" }, {});
      assert.equal(planSlot.kind, "document");
      if (planSlot.kind === "document") assert.match(planSlot.content, /Step one/);
      await adapter.interact({ session_id: created.session.id, interaction_id: planInt.id, action_id: "approve" }, {});
      assert.deepEqual(worker.uiResponses.at(-1), { type: "extension_ui_response", id: "plan-req-1", value: "approve" });

      // Third-party extension event bus (pi-subagents) -> AAP subagent Slot
      worker.emitUi({
        type: "extension_ui_request",
        id: "ev-1",
        method: "setStatus",
        statusKey: AA_EXT_STATUS_EVENT,
        statusText: JSON.stringify({
          channel: "pi-subagents:started",
          namespace: "pi-subagents",
          name: "started",
          phase: "started",
          correlationId: "sub-42",
          payload: { id: "sub-42", title: "Code reviewer", output: "Checking diff..." },
        }),
      });
      const slots = (await adapter.getSlots({ session_id: created.session.id }, {})).slots;
      assert.ok(slots.some((s) => s.id === "pi-subagents_sub-42" && s.role === "subagent"));

      worker.emitEvent({
        type: "tool_execution_end",
        toolCallId: "tc_1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "ok" }] },
        isError: false,
        durationMs: 42,
      });
      worker.emitEvent({ type: "agent_settled", aborted: false });

      // Manual /compact action emits live compaction notice with tokens
      const compactRes = await adapter.runCommand({ session_id: created.session.id, command_id: "compact", args: "keep diffs" }, {});
      assert.match(compactRes.notice ?? "", /80000/);
      const snapAfterCompact = await adapter.getSnapshot({ session_id: created.session.id }, {});
      const compNotice = snapAfterCompact.turns
        .flatMap((t) => t.items)
        .find((i) => i.type === "notice" && i.kind === "compaction");
      assert.ok(compNotice);
      assert.equal(compNotice.ext?.["aap/status"], "completed");
      assert.equal(compNotice.ext?.["aap/tokens_before"], 80_000);
      assert.equal(compNotice.ext?.["aap/tokens_after"], 12_000);

      // Native !cmd shortcut runs RPC bash command
      const bashSent = await adapter.send(
        { session_id: created.session.id, client_msg_id: "m-bash", parts: [{ type: "text", text: "!echo hi" }] },
        {},
      );
      assert.equal(bashSent.outcome, "started");
      assert.ok(worker.commands.some((c) => c.type === "bash" && c.payload.command === "echo hi"));

      await adapter.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("inspectPiLocalAuth detects expired OAuth, models.json custom providers, and subscription env vars", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-auth-test-"));
    try {
      const agentDir = path.join(tmp, "agent");
      mkdirSync(agentDir, { recursive: true });

      // Empty -> unauthenticated
      assert.equal(inspectPiLocalAuth(agentDir, {}).status, "unauthenticated");

      // Expired OAuth without refresh -> expired
      writeFileSync(
        path.join(agentDir, "auth.json"),
        JSON.stringify({ "google-ai-ultra": { type: "oauth", access: "tok", expires: Date.now() - 60_000 } }),
        "utf8",
      );
      assert.equal(inspectPiLocalAuth(agentDir, {}).status, "expired");

      // Custom models.json provider with apiKey -> authenticated
      writeFileSync(
        path.join(agentDir, "models.json"),
        JSON.stringify({ providers: { "my-gateway": { baseUrl: "https://gw.example/v1", apiKey: "sk-123", models: [] } } }),
        "utf8",
      );
      const fromModels = inspectPiLocalAuth(agentDir, {});
      assert.equal(fromModels.status, "authenticated");
      assert.equal(fromModels.accountLabel, "my-gateway");

      // Subscription env var (ZAI / Qwen Token Plan) -> authenticated
      const emptyDir = path.join(tmp, "empty-agent");
      mkdirSync(emptyDir, { recursive: true });
      assert.equal(inspectPiLocalAuth(emptyDir, { QWEN_TOKEN_PLAN_TEAM_API_KEY: "sk-sp-123" }).status, "authenticated");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles small-session compact gracefully with a benign notice and closes standalone compaction turn", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-compact-small-"));
    try {
      const agentDir = path.join(tmp, "agent");
      const sessionsRoot = path.join(tmp, "sessions");
      const repoDir = path.join(tmp, "repo");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(sessionsRoot, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      let activeWorker: FakePiRpcTransport | undefined;
      const adapter = await PiAgentAdapter.connect({
        agentDir,
        defaultCwd: repoDir,
        workerFactory: (req) => {
          const worker = new FakePiRpcTransport(req);
          activeWorker = worker;
          worker.customCommandHandler = (type, _payload, self) => {
            if (type === "compact") {
              self.emitEvent({ type: "compaction_start", reason: "manual" });
              self.emitEvent({
                type: "compaction_end",
                reason: "manual",
                result: undefined,
                aborted: false,
                willRetry: false,
                errorMessage: "Compaction failed: Nothing to compact (session too small)",
              });
              throw new AapError("internal", "Nothing to compact (session too small)");
            }
            return undefined;
          };
          return worker;
        },
      });

      const created = await adapter.createSession({ cwd: repoDir }, {});
      await adapter.send(
        { session_id: created.session.id, client_msg_id: "m-small-1", parts: [{ type: "text", text: "hi" }] },
        {},
      );
      activeWorker!.emitEvent({ type: "agent_settled", aborted: false });
      await new Promise((r) => setTimeout(r, 20));

      const compactCmdRes = await adapter.runCommand({ session_id: created.session.id, command_id: "compact" }, {});
      assert.match(compactCmdRes.notice ?? "", /Nothing to compact/i);

      const compactActionRes = await adapter.runSessionAction(
        { session_id: created.session.id, action_id: "compact" },
        {},
      );
      assert.match(compactActionRes.notice ?? "", /Nothing to compact/i);

      const snap = await adapter.getSnapshot({ session_id: created.session.id }, {});
      assert.equal(
        snap.turns.some((t) => t.status === "running"),
        false,
        "standalone compaction must not leave an orphaned running turn",
      );
      const compNotice = snap.turns
        .flatMap((t) => t.items)
        .find((i) => i.type === "notice" && i.kind === "compaction");
      assert.equal(compNotice?.type, "notice");
      if (compNotice?.type === "notice") {
        assert.equal(compNotice.title, "Nothing to compact");
        assert.equal(compNotice.ext?.["aap/status"], "completed");
      }

      await adapter.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
