# @anywhere-labs/aap-adapter-claude

First-party native AAP adapter for Claude Code, driven through the Claude Agent SDK (not ACP).

- Sessions, timeline, tool calls, permission and question interactions, plan approval
- Send / queue / steer / interrupt, fork, rewind (conversation and files), rename, delete
- Model, effort and permission-mode selections

New sessions and drafts share user, project and local Claude settings. The SDK's `default` model remains selectable. When no effort is configured, Claude chooses the level. Multi-key updates validate effort against the requested model before changing the live session.

Conversation rewind requires at least one retained turn. A request to drop every turn is rejected before any files change. A files-only rewind can still restore the first checkpoint.

```ts
import { ClaudeAgentAdapter } from "@anywhere-labs/aap-adapter-claude";
```

The `aap-adapter-claude` binary serves the adapter over MeshCall.

Source and tests: <https://github.com/anywhere-labs/anywhere-agent-protocol> (`adapters/claude`).
