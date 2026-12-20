import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  AapClient,
  AapError,
  WatchEventSchema,
  applyWatchEvent,
  connectStdio,
  serveStdio,
  type ClientSessionView,
} from "@anywhere-labs/aap";

import { AcpAgentAdapter, AcpJsonRpcConnection, JsonRpcRemoteError } from "../src/index.js";

function createDuplexJsonRpcPair() {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
  const mockAgentConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
  return { adapterConn, mockAgentConn };
}

test("ACP v2 Adapter: initialize, resume replay, FS path attachment, Plan Slots, Subagent bubbling & Elicitation", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aap-acp-v2-"));
  const imgPath = path.join(tmpDir, "diagram.png");
  await fs.writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  let sawPromptBlocks: unknown[] = [];
  let currentTitle = "Existing v2 Session";
  const deletedSessions: string[] = [];

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "claude-code", title: "Claude Code", version: "2.1.0" },
          capabilities: {
            session: {
              prompt: { image: {}, embeddedContext: {} },
              delete: {},
              setTitle: {},
              steering: {},
            },
          },
          authMethods: [],
        };

      case "session/list":
        return {
          sessions: [
            {
              sessionId: "acp_hist_1",
              cwd: tmpDir,
              title: currentTitle,
              createdAt: "2026-12-01T09:00:00Z",
              updatedAt: "2026-12-01T09:05:00Z",
            },
          ],
        };

      case "session/resume": {
        assert.deepEqual(params.replayFrom, { type: "start" });
        const sid = String(params.sessionId);
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "hist_u1",
            content: { type: "text", text: "Previous question" },
          },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "hist_a1",
            content: { type: "text", text: "Previous answer" },
          },
        });
        return {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "claude-sonnet-4-6",
              options: [{ value: "claude-sonnet-4-6", name: "Sonnet 4.6" }],
            },
            {
              id: "permission",
              name: "Permissions",
              category: "permission",
              currentValue: "bypassPermissions",
              options: [
                { value: "default", name: "Ask" },
                { value: "bypassPermissions", name: "Bypass All" },
              ],
            },
          ],
          availableCommands: [{ name: "review", description: "Review PR", input: { hint: "<pr>" } }],
        };
      }

      case "session/new":
        return {
          sessionId: "acp_live_1",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "claude-sonnet-4-6",
              options: [
                { value: "claude-sonnet-4-6", name: "Sonnet 4.6" },
                { value: "claude-opus-4-6", name: "Opus 4.6" },
              ],
            },
          ],
          availableCommands: [{ name: "compact", description: "Compact history" }],
        };

      case "session/prompt": {
        const sid = String(params.sessionId);
        sawPromptBlocks = params.prompt as unknown[];

        // Async v2 progression after returning immediate messageId acceptance
        setImmediate(() => {
          void (async () => {
            // Echo user chunk with same messageId (Adapter must attach stable_id & swallow duplicate bubble!)
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "user_message_chunk",
                messageId: "v2_native_user_1",
                content: { type: "text", text: "Inspect architecture" },
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_thought_chunk",
                messageId: "v2_thk_1",
                content: { type: "text", text: "Planning steps..." },
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "plan_update",
                plan: {
                  planId: "plan_arch",
                  title: "Architecture Plan",
                  type: "markdown",
                  markdown: "# Step 1\nVerify boundaries.",
                },
              },
            });

            // Spawn child Subagent and trigger a reverse permission request inside the child Subagent!
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "subagent_started",
                subagentSessionId: "sub_worker_1",
                title: "Security Auditor",
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: "sub_worker_1",
              parentSessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "sub_m1",
                content: { type: "text", text: "Auditing files..." },
              },
            });

            const permResp = await mockAgentConn.request<{ outcome: { outcome: string; optionId?: string } }>(
              "session/request_permission",
              {
                sessionId: "sub_worker_1",
                title: "Allow running security scanner?",
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "deny", name: "Deny", kind: "reject_once" },
                ],
              },
            );

            // Also request a structured Elicitation form
            const elicResp = await mockAgentConn.request<{ action: string; content?: Record<string, string> }>(
              "elicitation/create",
              {
                sessionId: sid,
                elicitationId: "elic_env_1",
                mode: "form",
                message: "Select target environment",
                requestedSchema: {
                  type: "object",
                  properties: {
                    env: { type: "string", title: "Environment", enum: ["staging", "prod"] },
                  },
                  required: ["env"],
                },
              },
            );

            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "subagent_completed",
                subagentSessionId: "sub_worker_1",
                status: "completed",
                summary: "Audit clean",
              },
            });

            // Stream reply in 2 chunks -> Adapter emits whole-item replacements
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "v2_reply_1",
                content: { type: "text", text: `Perm=${permResp.outcome.optionId}, ` },
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "v2_reply_1",
                content: { type: "text", text: `Env=${elicResp.content?.env}` },
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "end_turn",
              },
            });
          })();
        });

        return { messageId: "v2_native_user_1" };
      }

      case "session/set_title":
        currentTitle = String(params.title);
        return {};

      case "session/delete":
        deletedSessions.push(String(params.sessionId));
        return {};

      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn);
  assert.equal(adapter.negotiatedProtocolVersion, 2);

  // Connect two independent AAP clients over stdio pipes to verify multi-client watch & arbitration
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const server = serveStdio(adapter, { input: c2s, output: s2c });
  const client = connectStdio({ input: s2c, output: c2s });

  const c2s2 = new PassThrough();
  const s2c2 = new PassThrough();
  const server2 = serveStdio(adapter, { input: c2s2, output: s2c2 });
  const secondClient = connectStdio({ input: s2c2, output: c2s2 });

  // 1. Hydrate existing session via `session/resume({ replayFrom: { type: "start" } })`
  const { sessions } = await client.getSessions();
  assert.equal(sessions.length, 1);
  const histSnap = await client.getSnapshot({ session_id: "acp_hist_1" });
  assert.equal(histSnap.turns.length, 1);
  assert.equal(histSnap.turns[0]?.items[0]?.stable_id, "hist_u1");
  assert.equal(histSnap.session.selections.find((s) => s.id === "permission")?.tone, "danger");
  assert.equal(histSnap.session.commands[0]?.name, "review");

  // 2. Create live session & watch
  const { session: liveSession } = await client.createSession({ cwd: tmpDir, title: "Live v2" });
  assert.equal(liveSession.capabilities.send.available, true);
  assert.equal(liveSession.capabilities.interrupt.available, false);

  let view: ClientSessionView | undefined;
  const watchAc = new AbortController();
  const resolvedInteractions = new Set<string>();

  const watchTask = (async () => {
    for await (const ev of client.watchSession({ session_id: liveSession.id }, { signal: watchAc.signal })) {
      view = applyWatchEvent(view, ev);
      // Respond to bubbled subagent permission + form elicitation
      for (const inter of view?.interactions ?? []) {
        if (resolvedInteractions.has(inter.id)) continue;
        resolvedInteractions.add(inter.id);
        if (inter.role === "permission") {
          assert.equal(inter.slot_id, "sub_worker_1");
          const r1 = await client.interact({
            session_id: liveSession.id,
            interaction_id: inter.id,
            action_id: "allow_once",
          });
          assert.equal(r1.resolved, true);

          // Second client racing on the same interaction receives `interaction_closed`!
          await assert.rejects(
            () =>
              secondClient.interact({
                session_id: liveSession.id,
                interaction_id: inter.id,
                action_id: "deny",
              }),
            (err: unknown) => err instanceof AapError && err.code === "interaction_closed",
          );
        } else if (inter.role === "question") {
          await client.interact({
            session_id: liveSession.id,
            interaction_id: inter.id,
            action_id: "accept",
            input: { env: "prod" },
          });
        }
      }
      if (view?.turns[0]?.status === "completed" && view.session.status === "idle") {
        watchAc.abort();
      }
    }
  })();

  const sendRes = await client.send({
    session_id: liveSession.id,
    client_msg_id: "cmsg_live_1",
    parts: [
      { type: "text", text: "Inspect architecture" },
      { type: "attachment", path: imgPath, media_type: "image/png", name: "diagram.png" },
    ],
  });
  assert.equal(sendRes.outcome, "started");

  await watchTask;

  // Verify ACP received image bytes read from FS path while AAP snapshot strictly kept FS path (zero base64)!
  assert.equal((sawPromptBlocks[1] as { type: string }).type, "image");
  const finalUserItem = view!.turns[0]!.items[0]!;
  assert.equal(finalUserItem.type, "user");
  assert.equal(finalUserItem.stable_id, "v2_native_user_1");
  assert.equal(finalUserItem.parts[1]?.type, "attachment");
  assert.equal("data_base64" in (finalUserItem.parts[1] as Record<string, unknown>), false);

  // Verify Plan Document Slot & Subagent Timeline Slot
  const planSlot = await client.getSlot({ session_id: liveSession.id, slot_id: "plan_arch" });
  assert.equal(planSlot.kind, "document");
  if (planSlot.kind === "document") {
    assert.match(planSlot.content, /Verify boundaries/);
  }

  const subSlot = await client.getSlot({ session_id: liveSession.id, slot_id: "sub_worker_1" });
  assert.equal(subSlot.kind, "timeline");
  if (subSlot.kind === "timeline") {
    assert.equal(subSlot.turns[0]?.items[0]?.type, "message");
  }

  // Verify accumulated whole-item final message
  const msgItems = view!.turns[0]!.items.filter((it) => it.type === "message");
  assert.equal(msgItems.length, 1);
  if (msgItems[0]?.type === "message" && msgItems[0].parts[0]?.type === "text") {
    assert.equal(msgItems[0].parts[0].text, "Perm=allow_once, Env=prod");
  }

  // Rename & delete
  const renamed = await client.renameSession("acp_hist_1", "Renamed Title");
  assert.equal(renamed.session.title, "Renamed Title");
  await client.deleteSession("acp_hist_1");
  assert.deepEqual(deletedSessions, ["acp_hist_1"]);

  await secondClient.close();
  await server2.close();
  await client.close();
  await server.close();
  await adapter.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("ACP v1 Auto-Fallback Driver: non-blocking send over blocking v1 prompt, _session/steering, queue drain & legacy modes", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();

  const steeredTexts: string[] = [];
  let switchedMode = "ask";
  let finishPromptResolve: ((v: { stopReason: string }) => void) | null = null;
  let promptCount = 0;

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        // Reply with protocolVersion 1 even when probed with protocolVersion 2!
        return {
          protocolVersion: 1,
          agentInfo: { name: "pi-acp", title: "Pi Agent", version: "0.1.8" },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            sessionCapabilities: { list: {} },
          },
          _meta: { steering: { supported: true } },
        };

      case "session/list":
        return { sessions: [] };

      case "session/new":
        return {
          sessionId: "v1_sess_1",
          modes: {
            currentModeId: switchedMode,
            availableModes: [
              { id: "ask", name: "Ask" },
              { id: "code", name: "Code" },
            ],
          },
        };

      case "session/set_mode":
        switchedMode = String(params.modeId);
        return {};

      case "_session/steering": {
        const blocks = params.prompt as { text?: string }[];
        steeredTexts.push(blocks.map((b) => b.text ?? "").join(""));
        return {};
      }

      case "session/prompt": {
        promptCount += 1;
        const sid = String(params.sessionId);
        if (promptCount === 1) {
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "plan",
              entries: [{ content: "Inspect v1", status: "in_progress" }],
            },
          });
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "First turn reply" },
            },
          });
          return new Promise<{ stopReason: string }>((resolve) => {
            finishPromptResolve = resolve;
          });
        }
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Second queued turn reply" },
          },
        });
        return { stopReason: "end_turn" };
      }

      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { preferredVersion: "auto" });
  assert.equal(adapter.negotiatedProtocolVersion, 1);

  const { session } = await adapter.createSession({}, {});
  assert.equal(session.selections[0]?.id, "mode");

  // Legacy `session/set_mode` mapped seamlessly via `setSelections`
  const updatedSel = await adapter.setSelections({ session_id: session.id, values: { mode: "code" } }, {});
  assert.equal(updatedSel.selections[0]?.value, "code");
  assert.equal(switchedMode, "code");

  // `send` returns IMMEDIATELY even though ACP v1 `session/prompt` is still blocked!
  const firstSend = await adapter.send(
    {
      session_id: session.id,
      client_msg_id: "v1_m1",
      parts: [{ type: "text", text: "Start turn 1" }],
    },
    {},
  );
  assert.equal(firstSend.outcome, "started");

  const runningSnap = await adapter.getSnapshot({ session_id: session.id }, {});
  assert.equal(runningSnap.session.capabilities.send.available, false);
  assert.equal(runningSnap.session.capabilities.steer.available, true);
  assert.equal(runningSnap.session.capabilities.interrupt.available, true);

  // Mid-turn steer via `_session/steering`
  const steerRes = await adapter.send(
    {
      session_id: session.id,
      client_msg_id: "v1_steer_1",
      parts: [{ type: "text", text: "Also check edge cases" }],
      delivery: "steer",
    },
    {},
  );
  assert.equal(steerRes.outcome, "steered");
  assert.deepEqual(steeredTexts, ["Also check edge cases"]);

  // Queue a follow-up message while Turn 1 is still running
  const queuedRes = await adapter.send(
    {
      session_id: session.id,
      client_msg_id: "v1_queued_2",
      parts: [{ type: "text", text: "Queued turn 2" }],
    },
    {},
  );
  assert.equal(queuedRes.outcome, "queued");

  // Unblock v1 Turn 1 -> Turn 1 completes AND queued Turn 2 auto-dispatches & completes!
  finishPromptResolve!({ stopReason: "end_turn" });
  await new Promise((r) => setTimeout(r, 30));

  const finalSnap = await adapter.getSnapshot({ session_id: session.id }, {});
  assert.equal(finalSnap.turns.length, 2);
  assert.equal(finalSnap.queued.length, 0);
  assert.equal(finalSnap.session.status, "idle");

  await adapter.close();
});

test("ACP v2 Wire Compatibility: methodId, session.title, configId/boolean toggles, structured permission subject, terminal_update, usage_update, steer echo stable_id & container replay", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const seenConfigParams: Record<string, unknown>[] = [];
  const seenListCursors: Array<string | undefined> = [];
  let permOutcomeReceived: unknown = null;
  let emptySetConfigOnce = false;

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "mock-codex-acp", title: "Mock Codex", version: "2.10.0" },
          capabilities: {
            session: {
              prompt: { image: {}, embeddedContext: {} },
              delete: {},
              fork: {},
              title: {},
            },
          },
          authMethods: [
            { methodId: "api-key", type: "agent", name: "API Key", description: "Use API key" },
            { methodId: "oauth", type: "agent", name: "Account Login" },
          ],
          _meta: { steering: { supported: true } },
        };

      case "session/list":
        seenListCursors.push(typeof params.cursor === "string" ? params.cursor : undefined);
        return {
          sessions: [
            {
              sessionId: "v2_replay_1",
              cwd: os.tmpdir(),
              title: "Container Replay Session",
              updatedAt: "2026-12-01T10:00:00Z",
            },
          ],
          nextCursor: params.cursor ? undefined : "cursor_page_2",
        };

      case "session/new":
        return {
          sessionId: "v2_wire_1",
          configOptions: [
            {
              configId: "reasoning_effort",
              name: "Reasoning effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
            {
              configId: "fast-mode",
              name: "Fast mode",
              category: "speed",
              type: "boolean",
              currentValue: true,
            },
          ],
          availableCommands: [{ name: "status", description: "Show status" }],
        };

      case "session/set_config_option":
        seenConfigParams.push(params);
        // Simulate an agent returning empty `{}` on the second call to verify local fallback
        if (emptySetConfigOnce) {
          return {};
        }
        emptySetConfigOnce = true;
        return {
          configOptions: [
            {
              configId: "reasoning_effort",
              name: "Reasoning effort",
              category: "thought_level",
              type: "select",
              currentValue: params.configId === "reasoning_effort" ? params.value : "low",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
            {
              configId: "fast-mode",
              name: "Fast mode",
              category: "speed",
              type: "boolean",
              currentValue: params.configId === "fast-mode" ? params.value : true,
            },
          ],
        };

      case "session/set_title":
        return { title: params.title };

      case "_session/steering":
        setImmediate(() => {
          mockAgentConn.notify("session/update", {
            sessionId: String(params.sessionId),
            update: {
              sessionUpdate: "user_message_chunk",
              messageId: "steer_native_id_99",
              content: { type: "text", text: "Pivot to concise summary" },
            },
          });
          mockAgentConn.notify("session/update", {
            sessionId: String(params.sessionId),
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "reply_after_steer",
              content: { type: "text", text: "STEERED_OK" },
            },
          });
          mockAgentConn.notify("session/update", {
            sessionId: String(params.sessionId),
            update: {
              sessionUpdate: "state_update",
              state: "idle",
              stopReason: "end_turn",
              usage: { inputTokens: 1200, outputTokens: 45 },
            },
          });
        });
        return { outcome: "injected" };

      case "session/prompt": {
        const sid = String(params.sessionId);
        // Echo user chunk BEFORE RPC result returns (real codex-acp ordering!)
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "state_update",
            state: "running",
          },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "acp-prompt-v1:early_echo",
            content: { type: "text", text: "Run command" },
          },
        });

        setImmediate(() => {
          void (async () => {
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "terminal_update",
                terminalId: "exec-1",
                command: "echo OK",
                cwd: os.tmpdir(),
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "exec-1",
                kind: "execute",
                title: "echo OK",
                status: "in_progress",
                content: [{ type: "terminal", terminalId: "exec-1" }],
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: { sessionUpdate: "state_update", state: "requires_action" },
            });

            permOutcomeReceived = await mockAgentConn.request("session/request_permission", {
              sessionId: sid,
              title: "Run command?",
              description: "Allow running echo OK?",
              subject: {
                type: "tool_call",
                toolCall: {
                  toolCallId: "exec-1",
                  title: "echo OK",
                  kind: "execute",
                  rawInput: { command: "echo OK" },
                },
              },
              options: [
                { optionId: "allow_once", name: "Yes, proceed", kind: "allow_once" },
                { optionId: "cancel", name: "No", kind: "reject_once" },
              ],
            });

            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "terminal_update",
                terminalId: "exec-1",
                output: { data: Buffer.from("TERM_STDOUT_OK\n", "utf8").toString("base64") },
                exitStatus: { exitCode: 0, signal: null },
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "exec-1",
                name: "exec_command",
                status: "completed",
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: { sessionUpdate: "usage_update", used: 12345, size: 400000 },
            });
          })();
        });
        return { messageId: "acp-prompt-v1:early_echo" };
      }

      case "session/resume": {
        const sid = String(params.sessionId);
        // Real ACP v2 container notifications (`user_message` / `agent_message` + `*_chunk` + `replay_complete`)
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message", messageId: "u_r1", content: [] },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", messageId: "u_r1", content: { type: "text", text: "Turn 1 Q" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message", messageId: "a_r1", content: [] },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", messageId: "a_r1", content: { type: "text", text: "Turn 1 A" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message", messageId: "u_r2", content: [] },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", messageId: "u_r2", content: { type: "text", text: "Turn 2 Q" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message", messageId: "a_r2", content: [] },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", messageId: "a_r2", content: { type: "text", text: "Turn 2 A" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "replay_complete" },
        });
        return { configOptions: [] };
      }

      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "codex-mock" });
  assert.equal(adapter.negotiatedProtocolVersion, 2);

  // 1. Auth methods parsed from `methodId` + async `auth/status_update`
  const agents1 = await adapter.getAgents({}, {});
  assert.deepEqual(
    agents1.agents[0]?.auth.methods.map((m) => m.id),
    ["api-key", "oauth"],
  );
  mockAgentConn.notify("auth/status_update", {
    state: "authenticated",
    accounts: [{ label: "Pro Plan", active: true, email: "dev@example.com" }],
  });
  await new Promise((r) => setTimeout(r, 15));
  const agents2 = await adapter.getAgents({}, {});
  assert.equal(agents2.agents[0]?.auth.account_label, "Pro Plan");

  // 2. Cursor pagination in `getSessions`
  const listPage1 = await adapter.getSessions({}, {});
  assert.equal(listPage1.next_cursor, "cursor_page_2");
  const listPage2 = await adapter.getSessions({ cursor: "cursor_page_2" }, {});
  assert.equal(listPage2.next_cursor, undefined);
  assert.deepEqual(seenListCursors, [undefined, "cursor_page_2"]);

  // 3. `session/new` configId + boolean toggle + `capabilities.session.title` -> rename supported
  const { session } = await adapter.createSession({ cwd: os.tmpdir() }, {});
  assert.equal(session.capabilities.rename.supported, true);
  assert.equal(session.selections.find((s) => s.id === "reasoning_effort")?.kind, "single");
  assert.equal(session.selections.find((s) => s.id === "fast-mode")?.kind, "toggle");
  assert.equal(session.selections.find((s) => s.id === "fast-mode")?.value, true);

  // 4. `setSelections` sends discriminated `type: "id" | "boolean"` AND handles empty `{}` fallback
  const sel1 = await adapter.setSelections({ session_id: session.id, values: { reasoning_effort: "low" } }, {});
  assert.equal(sel1.selections.find((s) => s.id === "reasoning_effort")?.value, "low");
  const sel2 = await adapter.setSelections({ session_id: session.id, values: { "fast-mode": false } }, {});
  assert.equal(sel2.selections.find((s) => s.id === "fast-mode")?.value, false);
  assert.deepEqual(seenConfigParams, [
    { sessionId: session.id, configId: "reasoning_effort", type: "id", value: "low" },
    { sessionId: session.id, configId: "fast-mode", type: "boolean", value: false },
  ]);

  // 5. Structured permission subject (strict string summary, linked item_id) + terminal_update decoding + mid-turn steer echo stable_id
  let view: ClientSessionView | undefined;
  const watchAc = new AbortController();
  let approved = false;
  let steered = false;
  let steerItemId: string | undefined;

  const watchTask = (async () => {
    for await (const ev of adapter.watchSession({ session_id: session.id }, { signal: watchAc.signal })) {
      view = applyWatchEvent(view, ev);
      const inter = view?.interactions[0];
      if (inter && !approved) {
        approved = true;
        assert.equal(typeof inter.summary, "string");
        assert.match(inter.summary ?? "", /Allow running echo OK/);
        assert.equal(inter.item_id, "exec-1");
        await adapter.interact({ session_id: session.id, interaction_id: inter.id, action_id: "allow_once" }, {});
      }
      const tool = view?.turns[0]?.items.find((i) => i.type === "tool");
      if (tool && tool.type === "tool" && tool.status === "completed" && !steered) {
        steered = true;
        const sr = await adapter.send(
          {
            session_id: session.id,
            client_msg_id: "steer_cmsg_1",
            delivery: "steer",
            parts: [{ type: "text", text: "Pivot to concise summary" }],
          },
          {},
        );
        assert.equal(sr.outcome, "steered");
        steerItemId = sr.item_id;
      }
      if (view?.turns[0]?.status === "completed" && view.session.status === "idle") {
        watchAc.abort();
      }
    }
  })();

  await new Promise((r) => setTimeout(r, 15));
  await adapter.send(
    {
      session_id: session.id,
      client_msg_id: "prompt_cmsg_1",
      parts: [{ type: "text", text: "Run command" }],
    },
    {},
  );
  await watchTask;

  assert.deepEqual(permOutcomeReceived, { outcome: { outcome: "selected", optionId: "allow_once" } });
  const toolItem = view!.turns[0]!.items.find((i) => i.type === "tool");
  assert.equal(toolItem?.type, "tool");
  if (toolItem?.type === "tool") {
    assert.deepEqual(toolItem.output, { output: "TERM_STDOUT_OK\n", exit_code: 0 });
  }
  const userItems = view!.turns[0]!.items.filter((i) => i.type === "user");
  assert.equal(userItems.length, 2);
  assert.equal(userItems[0]?.stable_id, "acp-prompt-v1:early_echo");
  assert.equal(userItems.find((u) => u.id === steerItemId)?.stable_id, "steer_native_id_99");
  assert.deepEqual(view!.session.usage, {
    context_used_tokens: 12345,
    context_limit_tokens: 400000,
    input_tokens: 1200,
    output_tokens: 45,
  });

  // 6. Container replay (`user_message` / `agent_message` / `replay_complete`) yields 2 completed turns
  const replaySnap = await adapter.getSnapshot({ session_id: "v2_replay_1" }, {});
  assert.equal(replaySnap.turns.length, 2);
  assert.equal(replaySnap.turns[0]?.status, "completed");
  assert.equal(replaySnap.turns[1]?.status, "completed");
  assert.equal(replaySnap.turns[0]?.items[0]?.stable_id, "u_r1");
  assert.equal(replaySnap.turns[1]?.items[0]?.stable_id, "u_r2");

  await adapter.close();
});

test("ACP v1 Multi-Turn Cold Replay without messageId & usage_update + prompt usage", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "mock-v1-agent", version: "1.5.0" },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            sessionCapabilities: { list: {}, load: {} },
          },
        };

      case "session/list":
        return {
          sessions: [{ sessionId: "v1_hist_3turns", cwd: os.tmpdir(), title: "Three Turns" }],
        };

      case "session/load": {
        const sid = String(params.sessionId);
        // Replay 3 turns WITHOUT any `messageId` (real ACP v1 behavior)
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Q1" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A1" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Q2" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_1",
            kind: "read",
            title: "Read hello.txt",
            status: "completed",
          },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A2" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Q3" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A3" } },
        });
        return {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "model-a",
              options: [{ value: "model-a", name: "Model A" }],
            },
          ],
        };
      }

      case "session/prompt": {
        const sid = String(params.sessionId);
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Q4 reply" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 15000, size: 1000000 },
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 14900, outputTokens: 100 },
        };
      }

      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "v1-mock" });
  assert.equal(adapter.negotiatedProtocolVersion, 1);

  await adapter.getSessions({}, {});
  const snap = await adapter.getSnapshot({ session_id: "v1_hist_3turns" }, {});
  assert.equal(snap.load.state, "ready");
  assert.equal(snap.turns.length, 3);
  assert.deepEqual(
    snap.turns.map((t) => t.status),
    ["completed", "completed", "completed"],
  );
  assert.deepEqual(
    snap.turns[1]?.items.map((i) => i.type),
    ["user", "thinking", "tool", "message"],
  );

  // Follow-up live turn populates both `usage_update` (used/size) and prompt result usage (input/output)
  await adapter.send(
    { session_id: "v1_hist_3turns", client_msg_id: "v1_q4", parts: [{ type: "text", text: "Q4" }] },
    {},
  );
  await new Promise((r) => setTimeout(r, 25));
  const after = await adapter.getSnapshot({ session_id: "v1_hist_3turns" }, {});
  assert.equal(after.turns.length, 4);
  assert.deepEqual(after.session.usage, {
    context_used_tokens: 15000,
    context_limit_tokens: 1000000,
    input_tokens: 14900,
    output_tokens: 100,
  });

  await adapter.close();
});

test("ACP shared messageId across thinking + message + tool disambiguates item.id and isolates notification failures", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const sharedId = "msg_011CgGq91eugmrthebjzAygu";

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "mock-codex-acp", version: "1.0.0" },
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { list: {}, load: {} },
          },
        };
      case "session/list":
        return {
          sessions: [{ sessionId: "shared_id_sess", cwd: os.tmpdir(), title: "Shared ID Replay" }],
        };
      case "session/load": {
        const sid = String(params.sessionId);
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", messageId: "usr_1", content: { type: "text", text: "Hi" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", messageId: sharedId, content: { type: "text", text: "Step 1. " } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", messageId: sharedId, content: { type: "text", text: "Step 2." } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", messageId: sharedId, content: { type: "text", text: "Hello " } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", messageId: sharedId, content: { type: "text", text: "world!" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: sharedId, kind: "read", title: "Inspect", status: "in_progress" },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: sharedId, status: "completed" },
        });
        return {};
      }
      default:
        return {};
    }
  });

  // Register a throwing notification listener to confirm dispatchMessage stays isolated
  let sawSecond = false;
  adapterConn.onNotification(() => {
    throw new Error("boom in listener");
  });
  adapterConn.onNotification((method) => {
    if (method === "session/update") sawSecond = true;
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "codex-mock" });
  await adapter.getSessions({}, {});
  const snap = await adapter.getSnapshot({ session_id: "shared_id_sess" }, {});
  assert.equal(sawSecond, true);
  assert.equal(snap.load.state, "ready");
  assert.equal(snap.turns.length, 1);

  const items = snap.turns[0]!.items;
  assert.deepEqual(
    items.map((it) => it.type),
    ["user", "thinking", "message", "tool"],
  );
  assert.equal(new Set(items.map((it) => it.id)).size, 4);
  assert.deepEqual(
    items.map((it) => it.seq),
    [0, 1, 2, 3],
  );
  const thinking = items[1]!;
  const message = items[2]!;
  const tool = items[3]!;
  assert.equal(thinking.stable_id, sharedId);
  assert.equal(message.stable_id, sharedId);
  if (thinking.type === "thinking") assert.equal(thinking.text, "Step 1. Step 2.");
  if (message.type === "message") assert.deepEqual(message.parts, [{ type: "text", text: "Hello world!" }]);
  if (tool.type === "tool") assert.equal(tool.status, "completed");

  await adapter.close();
});

test("ACP v2 state_update numeric error.code normalizes to valid DomainError for WatchEventSchema", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "mock-codex-v2", version: "2.13.0" },
          capabilities: { session: { prompt: {} } },
        };
      case "session/new":
        return { sessionId: "v2_err_sess" };
      case "session/prompt": {
        const sid = String(params.sessionId);
        queueMicrotask(() => {
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "state_update", state: "running" },
          });
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m_err_1",
              content: { type: "text", text: "Model not supported" },
            },
          });
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "state_update",
              state: "idle",
              stopReason: "error",
              error: { code: -32603, message: "Model not supported" },
            },
          });
        });
        return { messageId: "u_err_1" };
      }
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "codex-v2" });
  const { session } = await adapter.createSession({ cwd: os.tmpdir() }, {});

  const ac = new AbortController();
  const seenEvents: unknown[] = [];
  const watchDone = (async () => {
    for await (const ev of adapter.watchSession({ session_id: session.id }, { signal: ac.signal })) {
      const parsed = WatchEventSchema.parse(ev);
      seenEvents.push(parsed);
      if (parsed.type === "turn_upsert" && parsed.turn.status === "error") {
        ac.abort();
      }
    }
  })();

  await adapter.send(
    { session_id: session.id, client_msg_id: "m_err_send", parts: [{ type: "text", text: "Hi" }] },
    {},
  );
  await watchDone;

  const errTurnEv = seenEvents.find(
    (e): e is Extract<ReturnType<typeof WatchEventSchema.parse>, { type: "turn_upsert" }> =>
      (e as { type?: string }).type === "turn_upsert" &&
      (e as { turn?: { status?: string } }).turn?.status === "error",
  );
  assert.ok(errTurnEv, "Expected a turn_upsert with status=error");
  assert.deepEqual(errTurnEv.turn.error, {
    code: "-32603",
    message: "Model not supported",
    retryable: true,
  });

  const reconnectSnap = await adapter.getSnapshot({ session_id: session.id }, {});
  WatchEventSchema.parse({ type: "snapshot", snapshot: reconnectSnap });
  assert.equal(reconnectSnap.turns[0]?.error?.code, "-32603");

  await adapter.close();
});

test("ACP v2 read-only _session/read + session/options hydration with lazy session/resume (no duplicate replay) & error.data.details", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const seenMethods: string[] = [];
  const resumeCalls: Record<string, unknown>[] = [];
  let configValue = "gpt-6.2-sol";

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    seenMethods.push(method);
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "mock-codex-v2", title: "Codex", version: "2.13.0" },
          capabilities: {
            session: {
              prompt: {},
              options: {},
              delete: {},
              title: {},
            },
          },
          _meta: {
            sessionRead: { supported: true },
          },
        };

      case "session/list":
        return {
          sessions: [
            { sessionId: "ro_ok", cwd: os.tmpdir(), title: "Healthy Read-Only" },
            { sessionId: "ro_provider_gone", cwd: os.tmpdir(), title: "Old Provider Session" },
            { sessionId: "ro_already_open", cwd: os.tmpdir(), title: "Already Open Session" },
          ],
        };

      case "_session/read": {
        const sid = String(params.sessionId);
        if (sid === "ro_already_open") {
          throw new JsonRpcRemoteError({
            code: -32600,
            message: "Invalid request",
            data: { reason: "session_already_open", sessionId: sid },
          });
        }
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", messageId: `${sid}_u1`, content: { type: "text", text: "Hello history" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", messageId: `${sid}_a1`, content: { type: "text", text: "Reply history" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "replay_complete" },
        });
        return {};
      }

      case "session/options":
        return {
          configOptions: [
            {
              configId: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: configValue,
              options: [
                { value: "gpt-6.2-sol", name: "6.2 Sol" },
                { value: "gpt-6-luna", name: "6 Luna" },
              ],
            },
          ],
          availableCommands: [{ name: "compact", description: "Compact conversation" }],
        };

      case "session/resume": {
        resumeCalls.push(params);
        const sid = String(params.sessionId);
        if (sid === "ro_provider_gone") {
          throw new JsonRpcRemoteError({
            code: -32603,
            message: "Internal error",
            data: {
              details: "This chat uses model provider “OpenAI”, which is no longer configured.",
            },
          });
        }
        if (params.replayFrom) {
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "user_message_chunk", messageId: `${sid}_u1`, content: { type: "text", text: "Open history" } },
          });
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "replay_complete" },
          });
        }
        return {
          configOptions: [
            {
              configId: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: configValue,
              options: [
                { value: "gpt-6.2-sol", name: "6.2 Sol" },
                { value: "gpt-6-luna", name: "6 Luna" },
              ],
            },
          ],
        };
      }

      case "session/set_config_option":
        configValue = String(params.value);
        return {
          configOptions: [
            {
              configId: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: configValue,
              options: [
                { value: "gpt-6.2-sol", name: "6.2 Sol" },
                { value: "gpt-6-luna", name: "6 Luna" },
              ],
            },
          ],
        };

      case "session/prompt": {
        const sid = String(params.sessionId);
        queueMicrotask(() => {
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", messageId: "live_a2", content: { type: "text", text: "Fresh reply" } },
          });
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
          });
        });
        return { messageId: "live_u2" };
      }

      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "codex-ro" });
  await adapter.getSessions({}, {});

  // 1. Opening `ro_provider_gone` hydrates via `_session/read` without calling `session/resume`!
  const roProviderSnap = await adapter.getSnapshot({ session_id: "ro_provider_gone" }, {});
  assert.equal(roProviderSnap.load.state, "ready");
  assert.equal(roProviderSnap.turns.length, 1);
  assert.equal(roProviderSnap.session.selections[0]?.id, "model");
  assert.equal(roProviderSnap.session.commands[0]?.name, "compact");
  assert.equal(resumeCalls.length, 0);

  // Trying to send on `ro_provider_gone` lazily calls `session/resume` without `replayFrom`, surfaces `data.details`,
  // leaves no ghost turn, and keeps `load.state === "ready"` so the conversation stays readable!
  await assert.rejects(
    () =>
      adapter.send(
        { session_id: "ro_provider_gone", client_msg_id: "c_fail_1", parts: [{ type: "text", text: "Continue" }] },
        {},
      ),
    (err: unknown) =>
      err instanceof AapError &&
      err.message.includes("no longer configured") &&
      !err.message.includes("Internal error"),
  );
  assert.equal(resumeCalls.length, 1);
  assert.equal("replayFrom" in resumeCalls[0]!, false);
  const afterFailedSend = await adapter.getSnapshot({ session_id: "ro_provider_gone" }, {});
  assert.equal(afterFailedSend.load.state, "ready");
  assert.equal(afterFailedSend.turns.length, 1);

  // 2. Opening `ro_ok` hydrates read-only; `setSelections` & `send` lazily attach once (no `replayFrom`) with zero duplicate history!
  const roOkSnap = await adapter.getSnapshot({ session_id: "ro_ok" }, {});
  assert.equal(roOkSnap.turns.length, 1);
  assert.equal(resumeCalls.length, 1);

  const selRes = await adapter.setSelections({ session_id: "ro_ok", values: { model: "gpt-6-luna" } }, {});
  assert.equal(selRes.selections[0]?.value, "gpt-6-luna");
  assert.equal(resumeCalls.length, 2);
  assert.equal(resumeCalls[1]?.sessionId, "ro_ok");
  assert.equal("replayFrom" in resumeCalls[1]!, false);

  await adapter.send(
    { session_id: "ro_ok", client_msg_id: "c_ok_2", parts: [{ type: "text", text: "Follow up" }] },
    {},
  );
  await new Promise((r) => setTimeout(r, 20));
  // Already resumed by setSelections, so send did NOT call session/resume again
  assert.equal(resumeCalls.length, 2);
  const afterOkSend = await adapter.getSnapshot({ session_id: "ro_ok" }, {});
  assert.equal(afterOkSend.turns.length, 2);

  // 3. `session_already_open` on `_session/read` seamlessly falls back to `session/resume({ replayFrom: { type: "start" } })`
  const alreadyOpenSnap = await adapter.getSnapshot({ session_id: "ro_already_open" }, {});
  assert.equal(alreadyOpenSnap.load.state, "ready");
  assert.equal(alreadyOpenSnap.turns.length, 1);
  assert.equal(seenMethods.includes("_session/read"), true);
  assert.deepEqual(resumeCalls[2]?.replayFrom, { type: "start" });

  await adapter.close();
});

test("ACP hydration isolates per-watcher AbortSignal, resets partial replay on full abort, and surfaces error.data.details on load failure", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  let readAttempts = 0;
  let releaseSecondRead: (() => void) | null = null;

  mockAgentConn.onRequest(async (method, rawParams, ctx) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "mock-cancel-v2", version: "2.0.0" },
          capabilities: { session: { prompt: {} } },
          _meta: { sessionRead: { supported: true } },
        };
      case "session/list":
        return {
          sessions: [
            { sessionId: "cancel_sess", cwd: os.tmpdir(), title: "Cancel Test" },
            { sessionId: "fail_sess", cwd: os.tmpdir(), title: "Fail Test" },
          ],
        };
      case "_session/read": {
        const sid = String(params.sessionId);
        if (sid === "fail_sess") {
          throw new JsonRpcRemoteError({
            code: -32603,
            message: "Internal error",
            data: { details: "Rollout file is corrupted on disk" },
          });
        }
        readAttempts += 1;
        // Emit partial first turn before waiting
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", messageId: "u_part", content: { type: "text", text: "First" } },
        });
        if (readAttempts === 1) {
          // Wait until cancelled by sole waiter aborting
          await new Promise<void>((_, reject) => {
            ctx.signal.addEventListener("abort", () => reject(new JsonRpcRemoteError({ code: -32800, message: "Cancelled" })), { once: true });
          });
          return {};
        }
        await new Promise<void>((resolve) => {
          releaseSecondRead = resolve;
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", messageId: "a_part", content: { type: "text", text: "Answer" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "replay_complete" },
        });
        return {};
      }
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "cancel-v2" });
  await adapter.getSessions({}, {});

  // 1. Load failure surfaces `data.details` rather than generic "Internal error"
  const failSnap = await adapter.getSnapshot({ session_id: "fail_sess" }, {});
  assert.equal(failSnap.load.state, "failed");
  assert.equal(failSnap.load.error?.message, "Rollout file is corrupted on disk");

  // 2. Sole waiter aborts mid-replay -> cancels hydration, resets partial turn, does NOT poison load.state="failed"
  const soleAc = new AbortController();
  const solePromise = adapter.getSnapshot({ session_id: "cancel_sess" }, { signal: soleAc.signal });
  await new Promise((r) => setTimeout(r, 20));
  soleAc.abort();
  await assert.rejects(() => solePromise, (err: unknown) => err instanceof AapError && err.code === "cancelled");
  await new Promise((r) => setTimeout(r, 20));

  // 3. Two concurrent waiters join retry; Waiter 1 aborts while Waiter 2 stays alive -> hydration completes cleanly with 1 turn (no duplicates!)
  const w1Ac = new AbortController();
  const w2Ac = new AbortController();
  const w1 = adapter.getSnapshot({ session_id: "cancel_sess" }, { signal: w1Ac.signal });
  const w2 = adapter.getSnapshot({ session_id: "cancel_sess" }, { signal: w2Ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  w1Ac.abort();
  await assert.rejects(() => w1, (err: unknown) => err instanceof AapError && err.code === "cancelled");
  assert.ok(releaseSecondRead, "Expected second read attempt to still be running for waiter 2");
  (releaseSecondRead as () => void)();
  const w2Snap = await w2;
  assert.equal(w2Snap.load.state, "ready");
  assert.equal(w2Snap.turns.length, 1);
  assert.equal(readAttempts, 2);

  await adapter.close();
});

test("ACP v1 falls back to session/resume when session/load returns -32002 and resume capability is advertised", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const seenMethods: string[] = [];

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    seenMethods.push(method);
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "mock-agy-v1", version: "1.5.16" },
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { list: {}, load: {}, resume: {} },
          },
        };
      case "session/list":
        return {
          sessions: [{ sessionId: "ide_only_sess", cwd: os.tmpdir(), title: "IDE Session" }],
        };
      case "session/load":
        throw new JsonRpcRemoteError({
          code: -32002,
          message: `Session not found: ${String(params.sessionId)}`,
        });
      case "session/resume":
        return {
          modes: {
            currentModeId: "agent",
            availableModes: [{ id: "agent", name: "Agent" }],
          },
        };
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "agy-mock" });
  await adapter.getSessions({}, {});
  const snap = await adapter.getSnapshot({ session_id: "ide_only_sess" }, {});
  assert.equal(snap.load.state, "ready");
  assert.deepEqual(
    seenMethods.filter((m) => m === "session/load" || m === "session/resume"),
    ["session/load", "session/resume"],
  );
  assert.equal(snap.session.selections[0]?.value, "agent");

  await adapter.close();
});

test("ACP v2 cold hydration & idle state_update preserve historical session.updated_at and parse git_patch diffs cleanly", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const historicalTs = "2026-10-09T09:05:00.000Z";

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "mock-codex-v2", version: "2.13.0" },
          capabilities: { session: { prompt: {}, options: {} } },
          _meta: { sessionRead: { supported: true } },
        };
      case "session/list":
        return {
          sessions: [
            {
              sessionId: "hist_diff_sess",
              cwd: os.tmpdir(),
              title: "Historical Edit",
              createdAt: "2026-10-09T09:00:00.000Z",
              updatedAt: historicalTs,
            },
          ],
        };
      case "_session/read": {
        const sid = String(params.sessionId);
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "Edit README" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "exec-diff-1",
            kind: "edit",
            title: "Editing files",
            status: "completed",
            content: [
              {
                type: "diff",
                changes: [{ operation: "modify", path: "/tmp/repo/README.md" }],
                patch: {
                  format: "git_patch",
                  text: [
                    "diff --git /tmp/repo/README.md /tmp/repo/README.md",
                    "--- /tmp/repo/README.md",
                    "+++ /tmp/repo/README.md",
                    "@@ -1,2 +1,2 @@",
                    " # Title",
                    "-Old line",
                    "+New line",
                  ].join("\n"),
                },
              },
              {
                type: "diff",
                changes: [{ operation: "add", path: "/tmp/repo/EMPTY.txt" }],
              },
            ],
          },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "subagent_update",
            sessionId: `${sid}:subagent:1`,
            title: "Icon design review",
          },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "subagent_update",
            sessionId: `${sid}:subagent:1`,
            state: { state: "idle", stopReason: "end_turn" },
          },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Updated." } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "replay_complete" },
        });
        return {};
      }
      case "session/options":
        return { configOptions: [] };
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "codex-diff" });
  await adapter.getSessions({}, {});

  const snap = await adapter.getSnapshot({ session_id: "hist_diff_sess" }, {});
  const parsed = WatchEventSchema.parse({ type: "snapshot", snapshot: snap });
  assert.equal(parsed.type, "snapshot");
  assert.equal(snap.session.updated_at, historicalTs);

  // Idle state_update while already idle must also keep historical updated_at unchanged!
  mockAgentConn.notify("session/update", {
    sessionId: "hist_diff_sess",
    update: { sessionUpdate: "state_update", state: "idle" },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await adapter.getSession({ session_id: "hist_diff_sess" }, {})).session.updated_at, historicalTs);

  const toolItem = snap.turns[0]?.items.find((it) => it.type === "tool");
  assert.ok(toolItem && toolItem.type === "tool");
  assert.equal(toolItem.diffs?.length, 2);
  assert.deepEqual(toolItem.diffs?.[0], {
    path: "/tmp/repo/README.md",
    old_text: "# Title\nOld line",
    new_text: "# Title\nNew line",
  });
  assert.deepEqual(toolItem.diffs?.[1], {
    path: "/tmp/repo/EMPTY.txt",
    new_text: "",
  });
  assert.equal(snap.slots.length, 1);
  assert.equal(snap.slots[0]?.id, "hist_diff_sess:subagent:1");
  assert.equal(snap.slots[0]?.title, "Icon design review");
  assert.equal(snap.slots[0]?.status, "completed");

  await adapter.close();
});

test("ACP runSessionAction reload re-hydrates a single idle session via session/load and rejects while running", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  let loadCalls = 0;
  let releasePrompt: () => void = () => {};

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "mock-acp-reload", version: "1.0.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, load: {} } },
        };
      case "session/list":
        return { sessions: [{ sessionId: "acp_reload_s1", cwd: os.tmpdir(), title: "ACP Reload" }] };
      case "session/load": {
        loadCalls += 1;
        const sid = String(params.sessionId);
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "user_message_chunk", messageId: `u_${loadCalls}`, content: { type: "text", text: `load-${loadCalls}` } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", messageId: `a_${loadCalls}`, content: { type: "text", text: `reply-${loadCalls}` } },
        });
        return {};
      }
      case "session/prompt":
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
        return { stopReason: "end_turn" };
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "acp-reload" });
  await adapter.getSessions({}, {});
  const before = await adapter.getSnapshot({ session_id: "acp_reload_s1" }, {});
  assert.equal(loadCalls, 1);
  assert.equal(before.turns.length, 1);

  const reloaded = await adapter.runSessionAction({ session_id: "acp_reload_s1", action_id: "reload" }, {});
  assert.equal(reloaded.session?.id, "acp_reload_s1");
  assert.equal(loadCalls, 2);
  const after = await adapter.getSnapshot({ session_id: "acp_reload_s1" }, {});
  assert.notEqual(after.epoch, before.epoch);
  const msg = after.turns[0]?.items.find((it) => it.type === "message");
  assert.ok(msg && msg.type === "message");
  assert.deepEqual(msg.parts, [{ type: "text", text: "reply-2" }]);

  // While running, reload must reject with busy.
  await adapter.send(
    { session_id: "acp_reload_s1", client_msg_id: "acp_busy", parts: [{ type: "text", text: "hold" }] },
    {},
  );
  await assert.rejects(
    () => adapter.runSessionAction({ session_id: "acp_reload_s1", action_id: "reload" }, {}),
    (err: unknown) => (err as { code?: string })?.code === "busy",
  );
  releasePrompt();
  await new Promise((r) => setTimeout(r, 20));
  await adapter.close();
});

test("ACP legacy models and modes map cleanly and update via session/set_model and current_model_update", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const seenCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    seenCalls.push({ method, params });
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "mock-legacy-models", version: "1.0.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, delete: {} } },
        };
      case "session/list":
        return { sessions: [] };
      case "session/new":
        return {
          sessionId: "legacy_s1",
          models: {
            currentModelId: "model-fast",
            availableModels: [
              { modelId: "model-fast", name: "Fast Model", description: "Low latency" },
              { modelId: "model-pro", name: "Pro Model", description: "Deep reasoning" },
            ],
          },
          modes: {
            currentModeId: "ask",
            availableModes: [
              { id: "ask", name: "Ask" },
              { id: "auto", name: "Auto" },
            ],
          },
        };
      case "session/set_model":
      case "session/set_mode":
      case "session/delete":
        return {};
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "legacy-acp", probeSettleMs: 10 });
  const created = await adapter.createSession({ cwd: os.tmpdir() }, {});
  assert.equal(created.session.selections.length, 2);
  assert.equal(created.session.selections[0]?.id, "model");
  assert.equal(created.session.selections[0]?.role, "model");
  assert.equal(created.session.selections[0]?.value, "model-fast");
  assert.equal(created.session.selections[0]?.options?.length, 2);
  assert.equal(created.session.selections[1]?.id, "mode");
  assert.equal(created.session.selections[1]?.value, "ask");

  const updated = await adapter.setSelections(
    { session_id: "legacy_s1", values: { mode: "auto", model: "model-pro" } },
    {},
  );
  // Model is applied before dependent/other selections
  const setterOrder = seenCalls
    .filter((c) => c.method === "session/set_model" || c.method === "session/set_mode")
    .map((c) => c.method);
  assert.deepEqual(setterOrder, ["session/set_model", "session/set_mode"]);
  assert.equal(updated.selections.find((s) => s.id === "model")?.value, "model-pro");
  assert.equal(updated.selections.find((s) => s.id === "mode")?.value, "auto");

  mockAgentConn.notify("session/update", {
    sessionId: "legacy_s1",
    update: { sessionUpdate: "current_model_update", currentModelId: "model-fast" },
  });
  await new Promise((r) => setTimeout(r, 20));
  const afterNotify = await adapter.getSession({ session_id: "legacy_s1" }, {});
  assert.equal(afterNotify.session.selections.find((s) => s.id === "model")?.value, "model-fast");

  await adapter.close();
});

test("ACP inspectContext probes once and cleanly deletes when agent supports session/delete", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  let newCalls = 0;
  const deletedIds: string[] = [];
  const listedIds = new Set<string>();

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "mock-kimi", version: "2.0.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, delete: {}, close: {} } },
        };
      case "session/list":
        return {
          sessions: [...listedIds].map((id) => ({ sessionId: id, cwd: os.tmpdir(), title: "Empty" })),
        };
      case "session/new": {
        newCalls += 1;
        const sid = `probe_del_${newCalls}`;
        listedIds.add(sid);
        // Simulate asynchronous available_commands_update emitted right after session/new
        setTimeout(() => {
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "compact", description: "Compact conversation" }],
            },
          });
        }, 5);
        return {
          sessionId: sid,
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "k2",
              options: [
                { value: "k2", name: "K2" },
                { value: "k2-think", name: "K2 Think" },
              ],
            },
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              currentValue: "ask",
              options: [
                { value: "ask", name: "Ask" },
                { value: "yolo", name: "YOLO" },
              ],
            },
          ],
        };
      }
      case "session/delete": {
        const sid = String(params.sessionId);
        deletedIds.push(sid);
        listedIds.delete(sid);
        return {};
      }
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "kimi", probeSettleMs: 60 });
  // Concurrent inspectContext calls share a single probe
  const [first, second] = await Promise.all([
    adapter.inspectContext({ cwd: os.tmpdir() }, {}),
    adapter.inspectContext({ cwd: os.tmpdir(), draft_selections: { model: "k2-think", mode: "yolo" } }, {}),
  ]);
  assert.equal(newCalls, 1);
  assert.deepEqual(deletedIds, ["probe_del_1"]);
  assert.equal(first.selections.find((s) => s.id === "model")?.value, "k2");
  assert.equal(first.selections.find((s) => s.id === "mode")?.value, "ask");
  assert.deepEqual(first.commands.map((c) => c.name), ["compact"]);
  assert.equal(second.selections.find((s) => s.id === "model")?.value, "k2-think");
  assert.equal(second.selections.find((s) => s.id === "mode")?.value, "yolo");

  // Subsequent inspectContext hits in-memory observed catalog without another session/new, and default mode stays "ask"
  const third = await adapter.inspectContext({ cwd: os.tmpdir() }, {});
  assert.equal(newCalls, 1);
  assert.equal(third.selections.find((s) => s.id === "mode")?.value, "ask");

  const listed = await adapter.getSessions({}, {});
  assert.equal(listed.sessions.length, 0);

  await adapter.close();
});

test("ACP inspectContext without session/delete retains hidden promotable draft session and adopts it in createSession", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  let newCalls = 0;
  const closedIds: string[] = [];
  const promptedIds: string[] = [];
  const persistedIds: string[] = [];

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "mock-opencode", version: "1.19.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } },
        };
      case "session/list":
        return {
          sessions: persistedIds.map((id) => ({ sessionId: id, cwd: os.tmpdir(), title: "Untitled" })),
        };
      case "session/new": {
        newCalls += 1;
        const sid = `draft_${newCalls}`;
        persistedIds.push(sid);
        setTimeout(() => {
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "init", description: "Init project" }],
            },
          });
        }, 5);
        return {
          sessionId: sid,
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "sonnet",
              options: [
                { value: "sonnet", name: "Sonnet" },
                { value: "opus", name: "Opus" },
              ],
            },
          ],
        };
      }
      case "session/set_config_option":
        return {};
      case "session/prompt":
        promptedIds.push(String(params.sessionId));
        return { stopReason: "end_turn" };
      case "session/close":
        closedIds.push(String(params.sessionId));
        return {};
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "opencode", probeSettleMs: 60 });
  const inspected = await adapter.inspectContext({ cwd: os.tmpdir() }, {});
  assert.equal(newCalls, 1);
  assert.equal(inspected.selections.find((s) => s.id === "model")?.value, "sonnet");
  assert.deepEqual(inspected.commands.map((c) => c.name), ["init"]);

  // Draft must stay hidden from getSessions before promotion
  const beforePromote = await adapter.getSessions({}, {});
  assert.equal(beforePromote.sessions.length, 0);

  // Switching cwd on inspectContext does not spawn a second draft session
  const inspectedOtherDir = await adapter.inspectContext({ cwd: "/nonexistent-other-dir" }, {});
  assert.equal(newCalls, 1);
  assert.equal(inspectedOtherDir.selections.find((s) => s.id === "model")?.value, "sonnet");

  // createSession with matching cwd adopts the exact draft sessionId with zero extra session/new!
  const created = await adapter.createSession(
    {
      cwd: os.tmpdir(),
      title: "Adopted Chat",
      selections: { model: "opus" },
      initial_send: { client_msg_id: "m_adopt", parts: [{ type: "text", text: "hi" }] },
    },
    {},
  );
  assert.equal(newCalls, 1);
  assert.equal(created.session.id, "draft_1");
  assert.equal(created.session.title, "Adopted Chat");
  assert.equal(created.session.selections.find((s) => s.id === "model")?.value, "opus");
  assert.deepEqual(created.session.commands.map((c) => c.name), ["init"]);
  assert.deepEqual(promptedIds, ["draft_1"]);

  // After promotion, session appears in getSessions
  const afterPromote = await adapter.getSessions({}, {});
  assert.deepEqual(afterPromote.sessions.map((s) => s.id), ["draft_1"]);

  await adapter.close();
  // Promoted session was NOT closed as a discarded draft
  assert.deepEqual(closedIds, []);
});

test("ACP unpromoted draft session is closed on adapter.close() when supportsClose is true", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const closedIds: string[] = [];

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "mock-closeable", version: "1.0.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } },
        };
      case "session/list":
        return { sessions: [] };
      case "session/new":
        return {
          sessionId: "abandoned_draft_1",
          configOptions: [
            { id: "model", name: "Model", category: "model", currentValue: "m1", options: [{ value: "m1", name: "M1" }] },
          ],
        };
      case "session/close":
        closedIds.push(String(params.sessionId));
        return {};
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "closeable", probeSettleMs: 0 });
  await adapter.inspectContext({ cwd: os.tmpdir() }, {});
  await adapter.close();
  assert.deepEqual(closedIds, ["abandoned_draft_1"]);
});

test("ACP initialCatalog skips cold probe, passive session/load isolates defaults, and auth_required probes fresh after authenticate", async () => {
  // 1. Seeded initialCatalog skips session/new entirely
  {
    const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
    let newCalls = 0;
    mockAgentConn.onRequest(async (method) => {
      if (method === "initialize") {
        return {
          protocolVersion: 1,
          agentInfo: { name: "seeded-agent", version: "1.0.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
        };
      }
      if (method === "session/new") {
        newCalls += 1;
        return { sessionId: "unexpected" };
      }
      return { sessions: [] };
    });
    const adapter = await AcpAgentAdapter.connect(adapterConn, {
      agentId: "seeded",
      initialCatalog: {
        selections: [
          {
            id: "model",
            kind: "single",
            role: "model",
            label: "Model",
            placement: "primary",
            value: "cached-m1",
            options: [{ value: "cached-m1", label: "Cached M1" }],
          },
        ],
      },
    });
    const res = await adapter.inspectContext({ cwd: os.tmpdir() }, {});
    assert.equal(newCalls, 0);
    assert.equal(res.selections[0]?.value, "cached-m1");
    await adapter.close();
  }

  // 2. A historical selection is not a default. Probe once, then keep the baseline isolated.
  {
    const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
    let newCalls = 0;
    mockAgentConn.onRequest(async (method) => {
      switch (method) {
        case "initialize":
          return {
            protocolVersion: 1,
            agentInfo: { name: "passive-agent", version: "1.0.0" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
          };
        case "session/list":
          return { sessions: [{ sessionId: "hist_1", cwd: os.tmpdir(), title: "History" }] };
        case "session/load":
          return {
            configOptions: [
              { id: "model", name: "Model", category: "model", currentValue: "hist-m", options: [{ value: "hist-m", name: "Hist M" }] },
            ],
          };
        case "session/new":
          newCalls += 1;
          return {
            sessionId: "fresh",
            configOptions: [
              { id: "model", name: "Model", currentValue: "new-m", options: [{ value: "new-m", name: "New" }] },
              { id: "mode", name: "Mode", currentValue: "ask", options: [{ value: "ask", name: "Ask" }] },
            ],
          };
        default:
          return {};
      }
    });
    const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "passive", probeSettleMs: 0 });
    await adapter.getSessions({}, {});
    await adapter.getSnapshot({ session_id: "hist_1" }, {});
    const res = await adapter.inspectContext({ cwd: os.tmpdir() }, {});
    assert.equal(newCalls, 1);
    assert.deepEqual(res.selections.map(s => s.value), ["new-m", "ask"]);
    assert.equal((await adapter.getSession({ session_id: "hist_1" }, {})).session.selections[0]?.value, "hist-m");
    await adapter.createSession({ cwd: os.tmpdir() }, {});
    mockAgentConn.notify("session/update", {
      sessionId: "hist_1", update: { sessionUpdate: "config_option_update", configOptions: [
        { id: "model", name: "Model", currentValue: "hist-m2" },
        { id: "mode", name: "Mode", currentValue: "yolo" },
      ] },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual((await adapter.getSession({ session_id: "hist_1" }, {})).session.selections.map(s => s.value), ["hist-m2", "yolo"]);
    assert.deepEqual((await adapter.inspectContext({}, {})).selections, res.selections);
    assert.equal(newCalls, 1);
    await adapter.close();
  }

  // 3. auth_required (-32000) during inspectContext surfaces unauthenticated and re-probes after authenticate
  {
    const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
    let authed = false;
    let newCalls = 0;
    mockAgentConn.onRequest(async (method) => {
      switch (method) {
        case "initialize":
          return {
            protocolVersion: 1,
            agentInfo: { name: "auth-agent", version: "1.0.0" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, delete: {} } },
            authMethods: [{ id: "login", name: "Sign in" }],
          };
        case "authenticate":
          authed = true;
          return {};
        case "session/new":
          newCalls += 1;
          if (!authed) {
            throw new JsonRpcRemoteError({ code: -32000, message: "Authentication required" });
          }
          return {
            sessionId: `authed_${newCalls}`,
            configOptions: [
              { id: "model", name: "Model", category: "model", currentValue: "post-auth", options: [{ value: "post-auth", name: "Post Auth" }] },
            ],
          };
        case "session/delete":
          return {};
        default:
          return {};
      }
    });
    const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "auth-acp", probeSettleMs: 0 });
    await assert.rejects(
      () => adapter.inspectContext({ cwd: os.tmpdir() }, {}),
      (err: unknown) => (err as { code?: string })?.code === "unauthenticated",
    );
    await adapter.authenticate({ method_id: "login" }, {});
    const res = await adapter.inspectContext({ cwd: os.tmpdir() }, {});
    assert.equal(res.selections.find((s) => s.id === "model")?.value, "post-auth");
    await adapter.close();
  }
});

test("ACP adapter closes pending URL elicitation on elicitation/complete notification", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  let sawInitCaps: Record<string, unknown> | undefined;
  mockAgentConn.onRequest(async (method, params) => {
    switch (method) {
      case "initialize":
        sawInitCaps = (params as { clientCapabilities?: Record<string, unknown> })?.clientCapabilities;
        return {
          protocolVersion: 1,
          agentInfo: { name: "elic-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
        };
      case "session/new":
        return { sessionId: "s_elic_url" };
      default:
        return {};
    }
  });
  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "elic-acp" });
  try {
    assert.ok((sawInitCaps?.elicitation as { form?: unknown; url?: unknown } | undefined)?.form);
    assert.ok((sawInitCaps?.elicitation as { form?: unknown; url?: unknown } | undefined)?.url);
    const created = await adapter.createSession({ cwd: os.tmpdir() }, {});
    const sid = created.session.id;

    const urlReq = mockAgentConn.request("elicitation/create", {
      sessionId: sid,
      elicitationId: "elic_url_acp_1",
      mode: "url",
      url: "https://example.com/acp-oauth",
      message: "Sign in to continue",
    });

    await new Promise((r) => setTimeout(r, 15));
    const snap = await adapter.getSnapshot({ session_id: sid }, {});
    assert.equal(snap.interactions.length, 1);
    assert.equal(snap.interactions[0]?.role, "external_action");

    mockAgentConn.notify("elicitation/complete", { elicitationId: "elic_url_acp_1" });
    assert.deepEqual(await urlReq, { action: "accept" });
    assert.equal((await adapter.getSnapshot({ session_id: sid }, {})).interactions.length, 0);
  } finally {
    await adapter.close();
  }
});

test("ACP session/list preserves historical updatedAt when createdAt is omitted", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const historical = "2026-12-09T18:37:55.347Z";
  mockAgentConn.onRequest(async (method) => {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "pi-like", version: "1.0.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
        };
      case "session/list":
        return {
          sessions: [
            { sessionId: "hist_only_updated", cwd: "/tmp/proj", title: "Old chat", updatedAt: historical },
            {
              sessionId: "hist_inverted",
              cwd: "/tmp/proj",
              title: "Inverted",
              createdAt: "2099-01-01T00:00:00.000Z",
              updatedAt: historical,
            },
          ],
        };
      default:
        return {};
    }
  });
  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "pi" });
  try {
    const { sessions } = await adapter.getSessions({}, {});
    const onlyUpdated = sessions.find((s) => s.id === "hist_only_updated");
    assert.ok(onlyUpdated);
    assert.equal(onlyUpdated.updated_at, historical);
    assert.equal(onlyUpdated.created_at, historical);
    assert.ok(onlyUpdated.created_at <= onlyUpdated.updated_at);

    const inverted = sessions.find((s) => s.id === "hist_inverted");
    assert.ok(inverted);
    assert.equal(inverted.updated_at, historical);
    assert.equal(inverted.created_at, historical);
  } finally {
    await adapter.close();
  }
});

test("ACP v1 sends type: 'id' on session/set_config_option and falls back without type on legacy -32602", async () => {
  // Case 1: Strict modern ACP v1 server (like CodeBuddy @genie/agent-harness) requires `type: "id"` on non-boolean options.
  {
    const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
    const seenConfigParams: Record<string, unknown>[] = [];
    let currentModel = "hy4-preview";
    let fastMode = false;

    mockAgentConn.onRequest(async (method, rawParams) => {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      switch (method) {
        case "initialize":
          return {
            protocolVersion: 1,
            agentInfo: { name: "codebuddy", version: "2.191.3" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
          };
        case "session/list":
          return { sessions: [] };
        case "session/new":
          return {
            sessionId: "cb_1",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: currentModel,
                options: [
                  { value: "hy4-preview", name: "HY4 Preview" },
                  { value: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
                ],
              },
              {
                id: "fast",
                name: "Fast Mode",
                type: "boolean",
                currentValue: fastMode,
              },
            ],
          };
        case "session/set_config_option":
          seenConfigParams.push(params);
          if (params.configId === "model") {
            if (params.type !== "id") {
              throw new JsonRpcRemoteError({
                code: -32602,
                message: "SetSessionConfigOptionRequest must have required property 'type'",
              });
            }
            currentModel = String(params.value);
          } else if (params.configId === "fast") {
            if (params.type !== "boolean") {
              throw new JsonRpcRemoteError({ code: -32602, message: "missing boolean type" });
            }
            fastMode = Boolean(params.value);
          }
          return {
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: currentModel,
                options: [
                  { value: "hy4-preview", name: "HY4 Preview" },
                  { value: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
                ],
              },
              {
                id: "fast",
                name: "Fast Mode",
                type: "boolean",
                currentValue: fastMode,
              },
            ],
          };
        default:
          return {};
      }
    });

    const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "codebuddy", preferredVersion: 1 });
    try {
      const created = await adapter.createSession(
        { cwd: "/tmp/proj", selections: { model: "deepseek-v4.1-flash", fast: true } },
        {},
      );
      const snap = await adapter.getSnapshot({ session_id: created.session.id }, {});
      const modelSel = snap.session.selections.find((s) => s.id === "model");
      const fastSel = snap.session.selections.find((s) => s.id === "fast");
      assert.equal(modelSel?.value, "deepseek-v4.1-flash");
      assert.equal(fastSel?.value, true);
      assert.equal(seenConfigParams.length, 2);
      assert.deepEqual(seenConfigParams[0], {
        sessionId: "cb_1",
        configId: "model",
        type: "id",
        value: "deepseek-v4.1-flash",
      });
      assert.deepEqual(seenConfigParams[1], {
        sessionId: "cb_1",
        configId: "fast",
        type: "boolean",
        value: true,
      });
    } finally {
      await adapter.close();
    }
  }

  // Case 2: Legacy ACP v1 server rejects unknown `type: "id"` with -32602; driver retries once without `type`.
  {
    const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
    const seenConfigParams: Record<string, unknown>[] = [];
    let currentModel = "a";

    mockAgentConn.onRequest(async (method, rawParams) => {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      switch (method) {
        case "initialize":
          return {
            protocolVersion: 1,
            agentInfo: { name: "legacy-v1", version: "0.9.0" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
          };
        case "session/list":
          return { sessions: [] };
        case "session/new":
          return {
            sessionId: "leg_1",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: currentModel,
                options: [
                  { value: "a", name: "A" },
                  { value: "b", name: "B" },
                ],
              },
            ],
          };
        case "session/set_config_option":
          seenConfigParams.push(params);
          if ("type" in params) {
            throw new JsonRpcRemoteError({ code: -32602, message: "unexpected property 'type'" });
          }
          currentModel = String(params.value);
          return {
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: currentModel,
                options: [
                  { value: "a", name: "A" },
                  { value: "b", name: "B" },
                ],
              },
            ],
          };
        default:
          return {};
      }
    });

    const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "legacy-v1", preferredVersion: 1 });
    try {
      const created = await adapter.createSession({ cwd: "/tmp/proj", selections: { model: "b" } }, {});
      const snap = await adapter.getSnapshot({ session_id: created.session.id }, {});
      assert.equal(snap.session.selections.find((s) => s.id === "model")?.value, "b");
      assert.equal(seenConfigParams.length, 2);
      assert.deepEqual(seenConfigParams[0], { sessionId: "leg_1", configId: "model", type: "id", value: "b" });
      assert.deepEqual(seenConfigParams[1], { sessionId: "leg_1", configId: "model", value: "b" });
    } finally {
      await adapter.close();
    }
  }
});

test("ACP advertises fs.readTextFile and serves fs/read_text_file reverse requests with slicing & validation", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aap-acp-fsread-"));
  const filePath = path.join(tmpDir, "notes.txt");
  await fs.writeFile(filePath, "line1\nline2\nline3\nline4\nline5", "utf8");

  let observedInitParams: Record<string, unknown> | undefined;

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        observedInitParams = params;
        return {
          protocolVersion: 1,
          agentInfo: { name: "doubao-cli", version: "1.0.0" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
        };
      case "session/list":
        return { sessions: [] };
      case "session/new":
        return { sessionId: "db_1" };
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "doubao" });
  try {
    // 1. Verify both v2 capabilities and v1 clientCapabilities advertise fs.readTextFile.
    const clientCaps = observedInitParams?.clientCapabilities as Record<string, unknown> | undefined;
    const caps = observedInitParams?.capabilities as Record<string, unknown> | undefined;
    assert.deepEqual(clientCaps?.fs, { readTextFile: true });
    assert.deepEqual(caps?.fs, { readTextFile: {} });

    await adapter.createSession({ cwd: tmpDir }, {});

    // 2. Full absolute path read.
    const full = await mockAgentConn.request<{ content: string }>("fs/read_text_file", {
      sessionId: "db_1",
      path: filePath,
    });
    assert.equal(full.content, "line1\nline2\nline3\nline4\nline5");

    // 3. Relative path resolved against session cwd + 1-based line & limit slicing.
    const slice = await mockAgentConn.request<{ content: string }>("fs/read_text_file", {
      sessionId: "db_1",
      path: "notes.txt",
      line: 2,
      limit: 2,
    });
    assert.equal(slice.content, "line2\nline3");

    // 4. Invalid line/limit returns JSON-RPC -32602.
    await assert.rejects(
      () => mockAgentConn.request("fs/read_text_file", { sessionId: "db_1", path: filePath, line: 0 }),
      (err: unknown) => err instanceof JsonRpcRemoteError && err.code === -32602,
    );

    // 5. Missing file or directory returns JSON-RPC -32000.
    await assert.rejects(
      () => mockAgentConn.request("fs/read_text_file", { sessionId: "db_1", path: path.join(tmpDir, "missing.txt") }),
      (err: unknown) => err instanceof JsonRpcRemoteError && err.code === -32000,
    );
    await assert.rejects(
      () => mockAgentConn.request("fs/read_text_file", { sessionId: "db_1", path: tmpDir }),
      (err: unknown) => err instanceof JsonRpcRemoteError && err.code === -32000,
    );
  } finally {
    await adapter.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ACP v1 cold-start hydration and fork recover Qoder-style Windows cwd mismatches via session/list", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const realCwd = "D:\\anywhere-labs\\project";
  const loadCwds: string[] = [];
  const forkCwds: string[] = [];

  mockAgentConn.onRequest(async (method, params) => {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "qoder-mock", version: "1.0.0" },
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { list: {}, fork: {} },
          },
        };
      case "session/list":
        // Simulate Qoder strict bucket key: scoped query with wrong casing returns empty, unscoped returns realCwd
        if (typeof p.cwd === "string" && p.cwd !== realCwd) {
          return { sessions: [] };
        }
        return {
          sessions: [
            { sessionId: "q_1", cwd: realCwd, title: "Qoder Session", updatedAt: "2026-12-17T00:00:00Z" },
          ],
        };
      case "session/load": {
        const cwd = String(p.cwd ?? "");
        loadCwds.push(cwd);
        if (cwd !== realCwd) {
          throw new JsonRpcRemoteError({ code: -32002, message: "Session not found for cwd" });
        }
        mockAgentConn.notify("session/update", {
          sessionId: String(p.sessionId),
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello Qoder" } },
        });
        mockAgentConn.notify("session/update", {
          sessionId: String(p.sessionId),
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi back" } },
        });
        return {};
      }
      case "session/fork": {
        const cwd = String(p.cwd ?? "");
        forkCwds.push(cwd);
        if (cwd !== realCwd) {
          throw new JsonRpcRemoteError({ code: -32002, message: "Session not found for fork cwd" });
        }
        return { sessionId: "q_1_fork", title: "Qoder Session (Fork)" };
      }
      default:
        return {};
    }
  });

  // Adapter starts with a different defaultCwd (simulating Connector cwd vs session project cwd)
  const adapter = await AcpAgentAdapter.connect(adapterConn, {
    agentId: "qoder",
    defaultCwd: "C:\\Connector\\Runtime",
  });
  try {
    // 1. Cold-start getSnapshot BEFORE getSessions() must discover realCwd via session/list and hydrate!
    const snap = await adapter.getSnapshot({ session_id: "q_1" }, {});
    assert.equal(snap.load.state, "ready");
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.session.cwd, realCwd);
    assert.deepEqual(loadCwds, [realCwd]);

    // 2. Fork must pass realCwd and hydrate the forked session cleanly!
    const forked = await adapter.forkSession({ session_id: "q_1" }, {});
    assert.equal(forked.session.id, "q_1_fork");
    assert.deepEqual(forkCwds, [realCwd]);
    const forkSnap = await adapter.getSnapshot({ session_id: "q_1_fork" }, {});
    assert.equal(forkSnap.load.state, "ready");
    assert.equal(forkSnap.turns.length, 1);

    // 3. Windows case-insensitive / forward-slash cwd filter in getSessions() still finds the session!
    const listed = await adapter.getSessions({ cwd: "d:/anywhere-labs/project/" }, {});
    assert.ok(listed.sessions.some((s) => s.id === "q_1"));
  } finally {
    await adapter.close();
  }
});

test("ACP v1 CodeBuddy replayFrom hydration, auth/status guard, idempotent cancelQueued, and Qwen disabled workflow_mode", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  let loggedIn = false;
  const loadParamsSeen: Array<Record<string, unknown>> = [];

  mockAgentConn.onRequest(async (method, params) => {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "codebuddy-mock", version: "2.0.0" },
          agentCapabilities: {
            loadSession: true,
            auth: { status: {} },
            sessionCapabilities: { list: {}, fork: {}, resume: {} },
          },
        };
      case "auth/status":
        return loggedIn
          ? { state: "authenticated", accounts: [{ email: "dev@example.com", active: true }] }
          : { state: "unauthenticated", accounts: [] };
      case "session/list":
        return { sessions: [{ sessionId: "cb_1", cwd: "/repo", title: "Existing" }] };
      case "session/new":
        return {
          sessionId: "cb_new",
          configOptions: [
            {
              id: "workflow_mode",
              name: "Workflow Mode",
              type: "select",
              currentValue: "off",
              options: [
                { value: "off", name: "Off" },
                { value: "on", name: "On" },
              ],
              _meta: { "qwen.workflowMode": { available: false, effective: false, reason: "workflow_unavailable" } },
            },
            {
              id: "strict_opt",
              name: "Strict Option",
              type: "select",
              currentValue: "a",
              options: [
                { value: "a", name: "A" },
                { value: "b", name: "B" },
              ],
            },
          ],
        };
      case "session/load":
        loadParamsSeen.push(p);
        // Only replay history when replayFrom: { type: "start" } is supplied (mirrors CodeBuddy AcpV1Bridge)
        if ((p.replayFrom as { type?: string } | undefined)?.type === "start") {
          mockAgentConn.notify("session/update", {
            sessionId: String(p.sessionId),
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Saved prompt" } },
          });
          mockAgentConn.notify("session/update", {
            sessionId: String(p.sessionId),
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Saved reply" } },
          });
        }
        return {};
      case "session/set_config_option":
        if (p.configId === "strict_opt") {
          throw new JsonRpcRemoteError({ code: -32603, message: "Option is unavailable in this session" });
        }
        return {};
      case "session/prompt":
        // Simulate CodeBuddy silently returning end_turn with empty output when auth expires mid-session
        if (!loggedIn) {
          return { stopReason: "end_turn" };
        }
        mockAgentConn.notify("session/update", {
          sessionId: String(p.sessionId),
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello!" } },
        });
        return { stopReason: "end_turn" };
      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "codebuddy", defaultCwd: "/repo" });
  try {
    // 1. Initial auth/status probe detects unauthenticated right at startup
    const agents = await adapter.getAgents({}, {});
    assert.equal(agents.agents[0]?.status, "unauthenticated");

    // 2. Cold-start hydration sends replayFrom: { type: "start" } so turns are restored (not turns=0)
    const snap = await adapter.getSnapshot({ session_id: "cb_1" }, {});
    assert.equal(snap.turns.length, 1);
    assert.deepEqual(loadParamsSeen[0]?.replayFrom, { type: "start" });

    // 3. Sending while unauthenticated rejects with AapError("unauthenticated") instead of silent empty reply
    const created = await adapter.createSession({ cwd: "/repo" }, {});
    await assert.rejects(
      () =>
        adapter.send(
          { session_id: created.session.id, client_msg_id: "m1", parts: [{ type: "text", text: "Hi" }] },
          {},
        ),
      (err: unknown) => err instanceof AapError && err.code === "unauthenticated",
    );

    // 4. Qwen unavailable workflow_mode is marked disabled=true and rejects with invalid_argument (never 500)
    const wfSel = created.session.selections.find((s) => s.id === "workflow_mode");
    assert.equal(wfSel?.disabled, true);
    assert.equal(wfSel?.disabled_reason, "workflow_unavailable");
    await assert.rejects(
      () => adapter.setSelections({ session_id: created.session.id, values: { workflow_mode: "on" } }, {}),
      (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
    );
    await assert.rejects(
      () => adapter.setSelections({ session_id: created.session.id, values: { strict_opt: "b" } }, {}),
      (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
    );

    // 5. Idempotent cancelQueued succeeds even if queue_id is already drained or missing
    const cancelRes = await adapter.cancelQueued({ session_id: created.session.id, queue_id: "q_already_gone" }, {});
    assert.deepEqual(cancelRes, { ok: true });

    // 6. Signing in externally recovers automatically on next send; mid-turn logout + empty reply yields auth_required error
    loggedIn = true;
    const sentOk = await adapter.send(
      { session_id: created.session.id, client_msg_id: "m2", parts: [{ type: "text", text: "Hi" }] },
      {},
    );
    assert.equal(sentOk.outcome, "started");
    await new Promise((r) => setTimeout(r, 40));
    loggedIn = false;
    await adapter.send(
      { session_id: created.session.id, client_msg_id: "m3", parts: [{ type: "text", text: "After logout" }] },
      {},
    );
    await new Promise((r) => setTimeout(r, 60));
    const afterEmpty = await adapter.getSnapshot({ session_id: created.session.id }, {});
    const lastTurn = afterEmpty.turns[afterEmpty.turns.length - 1];
    assert.equal(lastTurn?.status, "error");
    assert.equal(lastTurn?.error?.code, "auth_required");
  } finally {
    await adapter.close();
  }
});

function selectionOptions(model = "large", mode = "ask") {
  const choices = (...values: string[]) => values.map(value => ({ value, name: value }));
  return [
    { configId: "provider", category: "model", name: "Model", currentValue: model, options: choices("large", "small") },
    { id: "policy", category: "mode", name: "Mode", currentValue: mode, options: choices("ask", "yolo") },
    { id: "locked", name: "Locked", type: "boolean", currentValue: false, _meta: { disabled: true } },
    { id: "fast", name: "Fast", type: "boolean", currentValue: false },
    { id: "effort", name: "Effort", currentValue: model === "large" ? "high" : "low",
      options: model === "large" ? choices("high", "max") : choices("low") },
  ];
}

test("ACP handles legacy model and mode notifications on configOptions for drafts and live sessions", async (t) => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const sessionId = "mixed";
  mockAgentConn.onRequest(async method => {
    if (method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } };
    if (method === "session/new") return { sessionId, configOptions: selectionOptions() };
    throw new Error(`Unexpected request ${method}`);
  });
  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "mixed", probeSettleMs: 0 });
  t.after(() => adapter.close());
  const inspect = () => adapter.inspectContext({ cwd: os.tmpdir() }, {});
  const notify = async (currentModelId: string, currentModeId: string) => {
    mockAgentConn.notify("session/update", { sessionId, update: { sessionUpdate: "current_model_update", currentModelId } });
    mockAgentConn.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId } });
    await new Promise(resolve => setImmediate(resolve));
  };
  await inspect();
  await notify("small", "yolo");
  const draft = (await inspect()).selections;
  assert.deepEqual(draft.slice(0, 2).map(s => s.value), ["small", "yolo"]);
  assert.equal(draft[1]?.tone, "danger");
  const created = await adapter.createSession({ cwd: os.tmpdir() }, {});
  assert.deepEqual(created.session.selections, draft);
  await notify("large", "ask");
  const live = (await adapter.getSession({ session_id: sessionId }, {})).session.selections;
  assert.deepEqual(live.slice(0, 2).map(s => s.value), ["large", "ask"]);
  assert.deepEqual((await inspect()).selections, draft);
});

test("ACP buffers early and delayed setup, skips disabled/no-op writes and rechecks effort after switching models", async (t) => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const writes: string[] = [];
  let count = 0;
  const config = (sessionId: string, model = "large") => mockAgentConn.notify("session/update", {
    sessionId, update: { sessionUpdate: "config_option_update", configOptions: selectionOptions(model) },
  });
  mockAgentConn.onRequest(async (method, raw) => {
    const params = raw as { sessionId: string; configId: string; value: string };
    if (method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } };
    if (method === "session/new") {
      const sessionId = `direct-${++count}`;
      if (count === 1) config(sessionId);
      else setTimeout(() => config(sessionId), 5);
      return { sessionId };
    }
    if (method === "session/set_config_option") {
      writes.push(`${params.sessionId}/${params.configId}/${params.value}`);
      if (params.configId !== "provider" || params.value !== "small") {
        throw new JsonRpcRemoteError({ code: -32602, message: "disabled, redundant or stale" });
      }
      if (params.sessionId === "direct-1") {
        setTimeout(() => config(params.sessionId, "small"), 5);
        return {};
      }
      return { configOptions: selectionOptions("small").filter(o => o.id !== "effort") };
    }
    throw new Error(`Unexpected request ${method}`);
  });
  const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: "delayed" });
  t.after(() => adapter.close());
  const create = () => adapter.createSession({ selections: {
    effort: "max", fast: false, locked: true, provider: "small", policy: "ask",
  } }, {});
  const [first, second] = await Promise.all([create(), create()]);
  assert.deepEqual(writes.sort(), ["direct-1/provider/small", "direct-2/provider/small"]);
  assert.deepEqual(first.session.selections.map(s => s.value), ["small", "ask", false, false, "low"]);
  assert.deepEqual(second.session.selections.map(s => s.value), ["small", "ask", false, false]);
  const preview = await adapter.inspectContext({ draft_selections: { provider: "small", locked: true, effort: "invalid" } }, {});
  assert.deepEqual(preview.selections.map(s => s.value), ["small", "ask", false, false, undefined]);
  assert.deepEqual((await adapter.inspectContext({}, {})).selections.map(s => s.value), ["large", "ask", false, false, "high"]);
  await assert.rejects(adapter.setSelections({ session_id: first.session.id, values: { locked: true } }, {}), { code: "invalid_argument" });
  await assert.rejects(adapter.setSelections({ session_id: first.session.id, values: { typo: true } }, {}), { code: "invalid_argument" });
});

test("mapAcpSelections sorts effort options monotonically weak-to-strong and omits unset value", async () => {
  const { mapAcpSelections } = await import("../src/mapper.js");
  const mapped = mapAcpSelections([
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      options: [
        { value: "high", name: "High" },
        { value: "low", name: "Low" },
        { value: "xhigh", name: "Extra" },
        { value: "medium", name: "Medium" },
      ],
    },
  ]);
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0]?.value, undefined);
  assert.deepEqual(
    mapped[0]?.options?.map((o) => o.value),
    ["low", "medium", "high", "xhigh"],
  );
});
