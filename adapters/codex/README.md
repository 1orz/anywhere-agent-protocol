# @anywhere-labs/aap-adapter-codex

First-party native AAP adapter for Codex, driven through the `codex app-server` JSON-RPC protocol (not ACP).

- Threads are sessions: the session id is the Codex thread id, so sessions started by the Codex CLI or app show up and their history replays
- Send / queue / steer / interrupt, fork, rename, delete
- After a stop, delayed tool results can update their original row without restarting the turn. If Codex explicitly rejects a steer because the turn ended, automatic delivery starts one new turn. Explicit steering returns an error. A disconnect or timeout never triggers an automatic resend.
- On compatible servers, session actions edit plain text in the native queue and move submissions up. Rich inputs keep their original content. New desktop threads appear on the live connection. Attached subagent timelines follow item notifications directly.
- The optional bridge forwards HTTPS traffic to ChatGPT using Go’s HTTPS_PROXY and NO_PROXY environment settings. A newly authenticated adapter replaces the prior client on the same host. OS proxy auto-configuration scripts are not evaluated.
- Hosts can opt in with `shouldAutoTitle(sessionId)`. After a new unnamed session's first successful turn, `thread/sample` makes one extra request with the current model and context, without adding a turn. The adapter checks the host preference and existing name before saving with `thread/name/set`. Manual names take precedence. If sampling is unavailable or fails, the preview stays in place.
- Command and file-change approvals become AAP interactions
- Input requests respect Codex's `isBlocking` flag. Non-blocking RPCs remain answerable after the turn ends until Codex resolves the request or closes the thread.
- Async messages with questions appear as non-blocking forms. A reply steers a running turn or starts a new one. History restores unanswered questions and shows readable answers.
- Skipping an async question closes the form locally. Hosts can supply `hasInteractionReceipt(sessionId, interactionId)` to remember handled questions across restarts without storing answers.
- A context compaction notice reports its own progress in `ext["aap/status"]`. It switches to `completed` as soon as Codex finishes compacting, even if the turn continues.
- New conversations use the configured model and effort or the server default. The draft keeps its collaboration mode. Each selection update is validated as a whole before it takes effect. Resuming a thread during send cannot increase the permission level shown before sending.
- Reverting to zero turns clears usage and removed subagent timelines. Context compaction becomes available again after the next turn.
- `sessions.create` retries with the same `client_request_id` reuse the original thread. The adapter retains up to 128 recent request records in memory, plus any requests still in progress.

```ts
import { CodexAdapter } from "@anywhere-labs/aap-adapter-codex";

const adapter = await CodexAdapter.connect({ defaultCwd: process.cwd() });
```

The `aap-adapter-codex` binary serves the adapter over MeshCall. Requires the `codex` CLI on `PATH`.

Source and tests: <https://github.com/anywhere-labs/anywhere-agent-protocol> (`adapters/codex`).

## Experimental desktop transport

By default the adapter uses its own stdio App Server. An opt-in supervisor can launch a [local Go bridge](bridge/) before an isolated desktop App Server and pass its endpoint to AAP. Build the bridge separately with Go 1.24+ in `adapters/codex/bridge` using `go build -o /path/to/codex-bridge .`. The executable is not part of the npm package.

```ts
import { CodexAdapter, startCodexBridge } from "@anywhere-labs/aap-adapter-codex";

const bridge = await startCodexBridge(absoluteBridgePath);
try {
  // Host-specific setup. Set chatgpt_base_url only in a disposable profile.
  // Initialize the host and explicitly enable remoteControl/enable with ephemeral: true.
  const host = await launchIsolatedHost(bridge.chatgptBaseUrl, bridge.signal);
  try {
    const adapter = await CodexAdapter.connect({ desktop: { endpoint: bridge.endpoint, idleMs: 60_000 } });
    try { await serve(adapter); } finally { await adapter.close(); }
  } finally { await host.close(); }
} finally { bridge.close(); }
```

`launchIsolatedHost` and `serve` are supplied by the embedding application. Have the supervisor stop the host as soon as the bridge signal aborts. Use one trusted supervisor per profile. Both processes must see the same Codex home, account and workspace. Never save the bridge URL in a daily profile or print either endpoint. The bridge listens on an ephemeral IPv4 loopback port, issues a per-run host path and enrollment token, and authenticates one adapter by mutual HMAC challenge. It forwards other backend requests (potentially including account headers) to the fixed HTTPS ChatGPT upstream. A local HTTP listener cannot protect a host that continues sending credentials after another process rebinds the port. Keep experiments isolated, use test accounts, stop the host on bridge exit and discard its configuration before stopping the bridge. No automatic installation or persistent desktop configuration changes. Cloud/mobile pairing and coexistence are unverified and pairing routes are disabled.

New threads prefer a connected desktop. Opening a loaded desktop thread subscribes to its running turn. Disk-only reads stay passive. A writer conflict on resume permits one attempt on the other server. If both are locked the thread stays read-only. A failed delivery is never retried across servers. The managed process releases idle threads after 60 seconds by default (0 disables this). Running child threads, pending approvals and unsaved empty threads keep it alive. Reopening after a lost connection rechecks the host. Closing AAP leaves the desktop host running.

A disconnected adapter can reconnect to the same host. The bridge pings the host every 30 seconds and drops it after a 15-second pong timeout. Account-authenticated renewals keep the installation, server and environment IDs. The private URL authorizes local enrollment. The bridge checks binding and bearer presence locally and does not validate account credentials with OpenAI. Keep the URL private.

## Plans, goals and history

- Plan updates appear as checklist slots. Collaboration calls show their prompts, target threads and results in the timeline. A local image or audio attachment keeps its host path.
- A loaded thread exposes goal actions when the server answers `thread/goal/get`. Setting a goal saves it paused. Resume it explicitly to let Codex start working.
- `sessions.rewind` supports conversation history on servers with `thread/revert`. It keeps the selected turn and removes all later turns. Passing a null target removes the entire history. Files stay unchanged. Wait for pending work to finish and refresh if another client has changed the history.

## Native commands and child threads

- Enabled workspace skills appear as commands and refresh on `skills/changed`. Use `/review` to review uncommitted changes or supply custom review instructions. Select Plan or Default when the server lists collaboration modes.
- Native queue changes sync across connected clients. An older server without queue methods uses the in-memory queue. Promoting during an active turn claims the submission by deleting it before steering or interrupting. If Codex explicitly rejects the steer because the turn ended, AAP starts a new turn or restores the submission to the queue. Check the thread before resending after a disconnection or timeout.
- Open `subagent:<threadId>` to read a child timeline. Reading idle history leaves the writer lock free. Use its slot ID to send, steer or interrupt when available. Child approvals appear on the parent with the slot ID.
- Plans, file patches, tool progress and review notices update live. Open the turn’s diff document for file changes. The background terminals action lists existing commands and offers a separate stop action for each process.
- A fork can retain history through a specified turn. Inherited questions stay in the transcript. Child approvals and live questions belong to the verified parent. Hosts can supply the optional `forkParent` lookup to recover lineage on older servers that omit `forkedFromId`. If the source is unavailable, only clearly local questions are restored. Rewinding clears questions belonging to discarded turns. Audio paths can appear in history. Audio input stays disabled because the tested server omits the audio when preparing model input.
