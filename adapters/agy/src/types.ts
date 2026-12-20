// Wire protocol and local storage types for `@anywhere-labs/aap-adapter-agy`.

export type JsonRpcId = string | number;

export interface JsonRpcRequest<M extends string = string, P = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: M;
  params?: P;
}

export interface JsonRpcNotification<M extends string = string, P = unknown> {
  jsonrpc: "2.0";
  method: M;
  params?: P;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: R;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse<R = unknown> = JsonRpcSuccess<R> | JsonRpcFailure;
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

// ── Antigravity ACP Wire Shapes ────────────────────────────────────────────────────────────────────────────────

export type AgyContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | { type: "audio"; data: string; mimeType: string }
  | {
      type: "resource_link";
      uri: string;
      name?: string;
      mimeType?: string;
      title?: string;
      size?: number;
    }
  | {
      type: "resource";
      resource: { uri: string; mimeType?: string; text?: string; blob?: string };
    };

export interface AgyDiffChangeEntry {
  operation?: string;
  path?: string;
  oldPath?: string;
}

export type AgyToolCallContent =
  | { type: "content"; content: AgyContentBlock }
  | {
      type: "diff";
      path?: string;
      oldText?: string | null;
      newText?: string;
      diff?: { path?: string; oldText?: string | null; newText?: string };
      changes?: AgyDiffChangeEntry[];
      patch?: { format?: string; text?: string } | string;
    }
  | { type: "terminal"; terminalId: string; output?: string };

export interface AgyToolCallLocation {
  path: string;
  line?: number | null;
  endLine?: number | null;
}

export interface AgyToolCall {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  args?: unknown;
  content?: AgyToolCallContent[];
  locations?: AgyToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface AgyPlanEntry {
  id?: string;
  content: string;
  priority?: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed" | "skipped";
}

export interface AgyConfigSelectOption {
  value: string;
  name: string;
  description?: string | null;
}

export interface AgyConfigSelectGroup {
  group: string;
  name: string;
  options: AgyConfigSelectOption[];
}

export interface AgySessionConfigOption {
  id?: string;
  configId?: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type?: string;
  currentValue?: string | boolean;
  value?: string | boolean;
  options?: (AgyConfigSelectOption | AgyConfigSelectGroup)[];
  _meta?: Record<string, unknown> | null;
}

export interface AgySessionModeState {
  currentModeId: string;
  availableModes: { id: string; name: string; description?: string | null }[];
}

export interface AgyAvailableCommand {
  builtin?: boolean;
  name: string;
  description?: string;
  input?: { hint?: string } | null;
}

export interface AgyAuthMethod {
  id?: string;
  methodId?: string;
  name: string;
  description?: string | null;
  type?: string;
  args?: string[];
  _meta?: Record<string, unknown>;
}

export interface AgyTierInfo {
  name?: string;
  id?: string;
  upgradeUri?: string;
}

export interface AgyInitializeResult {
  protocolVersion: number;
  agentInfo?: { name: string; title?: string; version: string };
  agentCapabilities?: {
    loadSession?: boolean;
    load_session?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: {
      list?: Record<string, unknown> | null;
      resume?: Record<string, unknown> | null;
      load?: Record<string, unknown> | null;
      close?: Record<string, unknown> | null;
      fork?: Record<string, unknown> | null;
      additionalDirectories?: Record<string, unknown> | null;
      [k: string]: unknown;
    } | null;
    auth?: {
      logout?: Record<string, unknown> | null;
      [k: string]: unknown;
    } | null;
    _meta?: {
      antigravity?: {
        tier?: boolean | AgyTierInfo;
        systemPrompt?: { append?: boolean };
        [k: string]: unknown;
      };
      [k: string]: unknown;
    };
    [k: string]: unknown;
  };
  authMethods?: AgyAuthMethod[];
  _meta?: Record<string, unknown>;
}

export interface AgySessionListEntry {
  nativeMode?: import("./store.js").AgyPermissionPreset;
  archived?: boolean;
  stepCount?: number;
  isChild?: boolean;
  parentConversationId?: string;
  sessionId: string;
  cwd?: string;
  title?: string | null;
  summary?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface AgySessionSetupResult {
  nativeMode?: import("./store.js").AgyPermissionPreset;
  allowedModes?: import("./store.js").AgyPermissionPreset[];
  mimeTypes?: string[];
  supportsRevert?: boolean;
  sessionId?: string;
  cwd?: string;
  title?: string | null;
  models?: {
    availableModels?: Array<{ modelId: string; name: string; family?: string; familyName?: string;
      effort?: string; effortName?: string; description?: string; mimeTypes?: string[] }>;
    currentModelId?: string;
    defaultModelId?: string;
  } | null;
  modes?: AgySessionModeState | null;
  configOptions?: AgySessionConfigOption[] | null;
  availableCommands?: AgyAvailableCommand[] | null;
  _meta?: {
    antigravity?: {
      tier?: AgyTierInfo;
      [k: string]: unknown;
    };
    [k: string]: unknown;
  } | null;
}

export interface AgyPromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AgyPromptResult {
  stopReason?: string;
  usage?: AgyPromptUsage;
  _meta?: Record<string, unknown>;
}

export interface AgyPermissionOption {
  optionId: string;
  name: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AgyRequestPermissionParams {
  sessionId: string;
  title?: string;
  description?: string;
  subject?:
    | string
    | {
        type?: string;
        toolCall?: AgyToolCall;
        title?: string;
        description?: string;
        summary?: string;
        [k: string]: unknown;
      };
  toolCall?: AgyToolCall;
  options: AgyPermissionOption[];
}

export interface AgyElicitationParams {
  sessionId?: string;
  toolCallId?: string;
  elicitationId?: string;
  mode?: "form" | "url";
  message: string;
  url?: string;
  requestedSchema?: {
    type?: "object";
    properties?: Record<
      string,
      {
        type?: string;
        title?: string;
        description?: string;
        enum?: string[];
        enumNames?: string[];
        oneOf?: Array<{ const: string; title?: string; description?: string }>;
        anyOf?: Array<{ const: string; title?: string; description?: string }>;
        items?: {
          type?: string;
          enum?: string[];
          enumNames?: string[];
          oneOf?: Array<{ const: string; title?: string; description?: string }>;
          anyOf?: Array<{ const: string; title?: string; description?: string }>;
        };
        default?: string | boolean;
      }
    >;
    required?: string[];
  };
}

export type AgySessionUpdatePayload =
  | { sessionUpdate: "user_message_chunk"; content: AgyContentBlock }
  | { sessionUpdate: "agent_message_chunk"; content: AgyContentBlock }
  | { sessionUpdate: "agent_thought_chunk"; content: AgyContentBlock }
  | ({ sessionUpdate: "tool_call" } & AgyToolCall)
  | ({ sessionUpdate: "tool_call_update" } & AgyToolCall)
  | { sessionUpdate: "plan"; entries: AgyPlanEntry[] }
  | { sessionUpdate: "available_commands_update"; availableCommands: AgyAvailableCommand[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "config_option_update"; configOptions: AgySessionConfigOption[] }
  | { sessionUpdate: "session_info_update"; title?: string | null; updatedAt?: string | null }
  | { sessionUpdate: "usage_update"; used?: number; size?: number; cost?: { amount?: number; currency?: string } }
  | {
      sessionUpdate: "subagent_update";
      subagentId?: string;
      sessionId?: string;
      role?: string;
      title?: string;
      status?: string;
      state?: { status?: string; summary?: string };
      summary?: string;
    }
  | { sessionUpdate: string; [k: string]: unknown };

// ── CLI Discovery & Local Store Types ──────────────────────────────────────────────────────────────────────────

export interface AgyModelEntry {
  modelId: string;
  displayName: string;
}

export interface AgyModelFamily {
  id: string;
  name: string;
  thoughtLevels: string[];
  defaultThoughtLevel?: string;
  /** Native default variant in this family, cached independently of the open conversation. */
  defaultModelId?: string;
}

export interface AgyCustomAgentEntry {
  id: string;
  name: string;
  description?: string;
}

export interface AgyAnnotation {
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  planExecute?: boolean;
}

export interface AgyStoredSummary {
  sessionId: string;
  appDataDir: string;
  title?: string;
  preview?: string;
  cwd?: string;
  updatedAt?: string;
  stepCount: number;
  parentConversationId?: string;
  nestingDepth: number;
  notFullyIdle: boolean;
  killed: boolean;
  archived: boolean;
  hasPrecompactBackup: boolean;
}

export interface AgyUsageBucket {
  id: string;
  name: string;
  description?: string;
  window?: string;
  remaining_fraction: number;
  reset_time?: string;
}

export interface AgyUsageGroup {
  name: string;
  description?: string;
  buckets: AgyUsageBucket[];
}

export interface AgyUsageReport {
  status?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: AgyUsageGroup[];
    };
  };
}
