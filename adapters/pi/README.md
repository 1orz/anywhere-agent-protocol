# `@anywhere-labs/aap-adapter-pi`

First-party native **Anywhere Agent Protocol (AAP v0.1)** adapter for [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`).

## How it works

- **Zero-process JSONL history & tree mutations**: Scans `~/.pi/agent/sessions/` (or `$PI_CODING_AGENT_SESSION_DIR` / `settings.json:sessionDir`) directly without spawning a Pi process. Reconstructs v1/v2/v3 entry trees, full pre-compaction timelines, structured `edit`/`write` diffs, tool locations, `!cmd` bash executions, custom extension messages, and token/cost usage. Native `rename`, `delete`, inclusive turn `fork(upto_turn_id)`, and non-destructive tree `rewind(after_turn_id)` write directly to Pi's JSONL format so sessions remain 100% compatible with `pi /resume`.
- **Per-session `pi --mode rpc` worker pool**: Spawns lightweight `pi --mode rpc` workers on demand (with strict LF-only JSONL framing and idle eviction) so multiple sessions can run concurrently and use the user's installed Pi binary, Node runtime, extensions, skills, and MCP servers directly—with zero `npx` or ACP translation overhead.
- **Permission modes & Plan Mode**: Injects a zero-dependency embedded Pi extension (`-e`) that adds `full-access` (Pi default), `ask`, `ask_all`, `plan`, and `readonly` modes. Tool approvals become blocking AAP `permission` interactions; `plan` mode activates `aa_submit_plan` and presents a Markdown `plan` Document Slot + `plan_review` interaction (Approve / Revise / Decline). Mode switches take effect immediately without restarting the worker.
- **Project Trust visibility**: Detects untrusted `.pi/*` and `.agents/skills` resources and surfaces a non-blocking AAP interaction (`Trust & save` / `Allow once` / `Skip & remember`) backed by atomic updates to `~/.pi/agent/trust.json`, instead of Pi silently skipping project resources in headless mode.
- **Rich streaming & ecosystem support**: Maps Pi's `compaction_start`/`compaction_end` to live AAP compaction progress notices, `auto_retry_*` to retry notices, dynamic per-model `input_image` and thinking levels (`off`..`max`), native `!`/`!!` shortcut bash execution, `/compact`/`/bash`/`/stats`/`/export`/`/reload` action commands, extension UI dialogs (`select`/`confirm`/`input`/`editor`/`notify`/`setWidget`), and third-party extension event-bus traffic (such as `pi-subagents` / `pi-goal`) into AAP Slots.

## Session settings and rewind

Draft thinking levels follow the selected model. While the adapter is running it keeps the session's model, thinking level and auto-compaction choice across worker restarts, including before the first prompt and after a rewind to an empty conversation. Pi 1.10 also persists `set_auto_compaction` to its own settings file. The adapter skips this call when the worker already has the requested value.

After a rewind, token totals follow the active JSONL branch. An empty conversation has no prior token usage.

## Usage

```ts
import { PiAgentAdapter } from "@anywhere-labs/aap-adapter-pi";

const adapter = await PiAgentAdapter.connect({
  defaultCwd: process.cwd(),
});
```

## Build & test

```bash
yarn --cwd adapters/pi build
yarn --cwd adapters/pi test
```
