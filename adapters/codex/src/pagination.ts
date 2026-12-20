import type { Turn } from "@anywhere-labs/aap";
import { CodexRpcError, type CodexRpcLike, type CodexRpcRequestOptions } from "./rpc.js";

/** Default bounded tail size hydrated on initial open so large threads never serialize megabytes eagerly. */
export const DEFAULT_HYDRATE_TURNS = 20;

/** Hard upper bound for a single `thread/turns/list` RPC request. */
export const MAX_TURNS_PAGE_SIZE = 50;

/**
 * Starting `turn.seq` for paginated threads that still have older unloaded turns (`nextCursor != null`).
 * Allows prepending up to ~1,000,000 older turns with strictly ascending positive `seq >= 1` without
 * mutating already-emitted `turn.seq` values or rotating `epoch`.
 */
export const PAGINATED_BASE_SEQ = 1_000_000;

/**
 * Soft byte ceiling for turns returned in a single AAP `Snapshot` / `TimelineSlice` frame, well under
 * MeshCall's 64 MiB transport frame cap. When a multi-turn slice exceeds this budget, older turns are
 * trimmed and `has_more` is set to `true` (always retaining at least the newest 1 turn).
 */
export const MAX_TIMELINE_SLICE_BYTES = 12 * 1024 * 1024;

/** Maximum pages read when scanning a fork's source thread via `thread/turns/list` (`itemsView: "notLoaded"`). */
const MAX_FORK_SOURCE_PAGES = 40;
const FORK_SOURCE_PAGE_SIZE = 100;

/** Maximum pages read when verifying tail headers for `rewindSession` (`itemsView: "notLoaded"`). */
const MAX_REWIND_HEADER_PAGES = 20;

export interface ThreadTurnsListResult {
  data?: any[];
  nextCursor?: string | null;
  backwardsCursor?: string | null;
  itemsRevision?: string | null;
}

export interface ThreadHeadReadResult {
  thread: any;
  /** Turns in chronological (oldest -> newest) order, or `undefined` when caller should try `thread/resume` fallback. */
  turns: any[] | undefined;
  /** Opaque `thread/turns/list` cursor pointing to older turns before `turns[0]`, or `null` when complete. */
  olderCursor: string | null;
  /** True when turns were fetched via `thread/turns/list` rather than full `thread/read(includeTurns: true)`. */
  paginated: boolean;
}

export interface ReadThreadHeadOptions {
  maxTurns?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  turnsListUnsupported?: boolean;
  onTurnsListUnsupported?: () => void;
  /** When true, an empty `turns: []` with non-empty `preview` triggers legacy fallback to `thread/resume`. */
  allowResumeFallbackForUnprojected?: boolean;
}

export function clampTurnsPageLimit(requested?: number): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) return DEFAULT_HYDRATE_TURNS;
  const n = Math.floor(requested);
  if (n <= 0) return 1;
  return Math.min(n, MAX_TURNS_PAGE_SIZE);
}

/** True when `codex app-server` rejects `thread/turns/list` because it is an older version without pagination. */
export function isTurnsListUnsupportedError(err: unknown): boolean {
  if (err instanceof CodexRpcError && err.code === -32601) return true;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("method not found") ||
    msg.includes("unknown method") ||
    msg.includes("unknown variant") ||
    msg.includes("-32601") ||
    msg.includes("list_turns is not supported") ||
    msg.includes("turns/list is not supported")
  );
}

/**
 * Reads thread metadata + a bounded page of recent turns without triggering full-history hydration on
 * modern paginated Codex threads (`historyMode: "paginated"`):
 * 1. Calls `thread/read { threadId, includeTurns: false }` (or `includeTurns: true` when pagination is
 *    already known to be unsupported on this server).
 * 2. If `thread/read` already returned non-empty `turns` (legacy server/mock ignoring `includeTurns: false`),
 *    uses them directly in 1 RPC.
 * 3. Otherwise calls `thread/turns/list { threadId, limit, sortDirection: "desc", itemsView: "full" }` and
 *    reverses the returned page into chronological order while preserving `nextCursor`.
 * 4. If `thread/turns/list` is unsupported (`-32601`), remembers that on the connection and falls back to
 *    `thread/read { threadId, includeTurns: true }` only when needed.
 */
export async function readThreadMetadataAndRecentTurns(
  rpc: CodexRpcLike,
  threadId: string,
  opts: ReadThreadHeadOptions = {},
): Promise<ThreadHeadReadResult> {
  const rpcOpts: CodexRpcRequestOptions = {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
  const limit = clampTurnsPageLimit(opts.maxTurns);
  const useLegacyFullRead = Boolean(opts.turnsListUnsupported);

  const metaRes = await rpc.request<{ thread?: any }>(
    "thread/read",
    { threadId, includeTurns: useLegacyFullRead },
    rpcOpts,
  );
  const thread = metaRes?.thread ?? null;
  if (!thread) {
    return { thread: null, turns: undefined, olderCursor: null, paginated: false };
  }

  const readTurns = Array.isArray(thread.turns) ? thread.turns : undefined;
  const hasExpectedHistory =
    opts.allowResumeFallbackForUnprojected !== false &&
    typeof thread.preview === "string" &&
    thread.preview.trim().length > 0;

  // Legacy servers (or test fakes) that already returned projected turns on the first `thread/read`:
  // use them directly without issuing a redundant second RPC.
  if (readTurns && readTurns.length > 0) {
    return { thread, turns: readTurns, olderCursor: null, paginated: false };
  }
  if (useLegacyFullRead) {
    if (readTurns && !hasExpectedHistory) {
      return { thread, turns: readTurns, olderCursor: null, paginated: false };
    }
    return { thread, turns: undefined, olderCursor: null, paginated: false };
  }

  // Modern paginated Codex servers (`codex-cli` with `thread/turns/list`): fetch only the newest `limit` turns.
  try {
    const page = await rpc.request<ThreadTurnsListResult>(
      "thread/turns/list",
      {
        threadId,
        limit,
        sortDirection: "desc",
        itemsView: "full",
      },
      rpcOpts,
    );
    const rawDesc = Array.isArray(page?.data) ? page.data : [];
    const chronological = [...rawDesc].reverse();
    const olderCursor = typeof page?.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : null;
    if (chronological.length === 0 && hasExpectedHistory && thread.historyMode !== "paginated") {
      return { thread, turns: undefined, olderCursor: null, paginated: true };
    }
    return { thread, turns: chronological, olderCursor, paginated: true };
  } catch (err) {
    if (!isTurnsListUnsupportedError(err)) throw err;
    opts.onTurnsListUnsupported?.();
  }

  // Fallback for older Codex servers that do not implement `thread/turns/list`.
  if (readTurns && readTurns.length === 0 && !hasExpectedHistory && thread.historyMode !== "paginated") {
    return { thread, turns: readTurns, olderCursor: null, paginated: false };
  }
  try {
    const fullRes = await rpc.request<{ thread?: any }>(
      "thread/read",
      { threadId, includeTurns: true },
      rpcOpts,
    );
    const fullThread = fullRes?.thread ?? thread;
    const fullTurns = Array.isArray(fullThread?.turns) ? fullThread.turns : undefined;
    if (fullTurns && (fullTurns.length > 0 || !hasExpectedHistory)) {
      return { thread: fullThread, turns: fullTurns, olderCursor: null, paginated: false };
    }
    return { thread: fullThread, turns: undefined, olderCursor: null, paginated: false };
  } catch (err) {
    if (isTurnsListUnsupportedError(err)) {
      return { thread, turns: undefined, olderCursor: null, paginated: false };
    }
    throw err;
  }
}

/** Fetches the next older page of turns via `thread/turns/list` (`sortDirection: "desc"`), returned chronologically. */
export async function readOlderTurnsPage(
  rpc: CodexRpcLike,
  threadId: string,
  cursor: string,
  limit: number,
  opts: CodexRpcRequestOptions = {},
): Promise<{ turns: any[]; nextCursor: string | null }> {
  const page = await rpc.request<ThreadTurnsListResult>(
    "thread/turns/list",
    {
      threadId,
      cursor,
      limit: clampTurnsPageLimit(limit),
      sortDirection: "desc",
      itemsView: "full",
    },
    opts,
  );
  const rawDesc = Array.isArray(page?.data) ? page.data : [];
  const nextCursor = typeof page?.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : null;
  return { turns: [...rawDesc].reverse(), nextCursor };
}

/**
 * Fetches lightweight turn headers (`itemsView: "notLoaded"`, ~100 bytes/turn) from newest backwards
 * so `rewindSession` can verify remote tail turn IDs and statuses without downloading megabytes of items.
 * Returns `null` when `thread/turns/list` is unsupported so the caller can fall back to `thread/read`.
 */
export async function listRecentTurnHeaders(
  rpc: CodexRpcLike,
  threadId: string,
  minCount: number,
  opts: CodexRpcRequestOptions = {},
): Promise<{ turns: any[]; complete: boolean } | null> {
  const target = Math.max(1, minCount);
  const collectedDesc: any[] = [];
  let cursor: string | null = null;
  let pages = 0;

  while (collectedDesc.length < target && pages < MAX_REWIND_HEADER_PAGES) {
    const remaining = target - collectedDesc.length;
    const limit = Math.min(Math.max(remaining, 25), 100);
    let page: ThreadTurnsListResult;
    try {
      page = await rpc.request<ThreadTurnsListResult>(
        "thread/turns/list",
        {
          threadId,
          ...(cursor ? { cursor } : {}),
          limit,
          sortDirection: "desc",
          itemsView: "notLoaded",
        },
        opts,
      );
    } catch (err) {
      if (pages === 0 && isTurnsListUnsupportedError(err)) return null;
      throw err;
    }
    const batch = Array.isArray(page?.data) ? page.data : [];
    collectedDesc.push(...batch);
    const next = typeof page?.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : null;
    pages += 1;
    if (!next || next === cursor || batch.length === 0) {
      cursor = next === cursor ? null : next;
      break;
    }
    cursor = next;
  }

  return { turns: collectedDesc.reverse(), complete: cursor === null };
}

/**
 * Reads the earliest turn header (`sortDirection: "asc"`, `itemsView: "notLoaded"`, `limit: 1`) so
 * `rewindSession({ after_turn_id: null })` on a partially loaded paginated thread can still locate turn 1
 * without hydrating the entire rollout.
 */
export async function readEarliestTurnHeader(
  rpc: CodexRpcLike,
  threadId: string,
  opts: CodexRpcRequestOptions = {},
): Promise<any | null> {
  try {
    const page = await rpc.request<ThreadTurnsListResult>(
      "thread/turns/list",
      {
        threadId,
        limit: 1,
        sortDirection: "asc",
        itemsView: "notLoaded",
      },
      opts,
    );
    const first = Array.isArray(page?.data) ? page.data[0] : undefined;
    return first ?? null;
  } catch (err) {
    if (isTurnsListUnsupportedError(err)) return null;
    throw err;
  }
}

/**
 * Reads a fork source thread's turn headers for interactive-item ownership indexing without triggering a full
 * `thread/read(includeTurns: true)` on large paginated threads. Prefers `thread/turns/list` with
 * `itemsView: "notLoaded"` (~100 bytes/turn) and falls back to `thread/read(includeTurns: true)` only when
 * `thread/turns/list` is unsupported.
 */
export async function readSourceTurnsForFork(
  rpc: CodexRpcLike,
  threadId: string,
  opts: CodexRpcRequestOptions = {},
): Promise<{ turns: any[]; headerOnly: boolean } | null> {
  const collectedDesc: any[] = [];
  let cursor: string | null = null;
  let pages = 0;

  while (pages < MAX_FORK_SOURCE_PAGES) {
    let page: ThreadTurnsListResult;
    try {
      page = await rpc.request<ThreadTurnsListResult>(
        "thread/turns/list",
        {
          threadId,
          ...(cursor ? { cursor } : {}),
          limit: FORK_SOURCE_PAGE_SIZE,
          sortDirection: "desc",
          itemsView: "notLoaded",
        },
        opts,
      );
    } catch (err) {
      if (pages === 0 && isTurnsListUnsupportedError(err)) {
        const { thread } = await rpc.request<{ thread?: any }>(
          "thread/read",
          { threadId, includeTurns: true },
          opts,
        );
        return thread?.id === threadId && Array.isArray(thread.turns)
          ? { turns: thread.turns, headerOnly: false }
          : null;
      }
      throw err;
    }
    const batch = Array.isArray(page?.data) ? page.data : [];
    collectedDesc.push(...batch);
    const next = typeof page?.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : null;
    pages += 1;
    if (!next || next === cursor || batch.length === 0) {
      cursor = next === cursor ? null : next;
      break;
    }
    cursor = next;
  }

  return { turns: collectedDesc.reverse(), headerOnly: true };
}

/**
 * Merges a freshly fetched paginated tail (`tailTurns`, chronological) onto already-loaded turns
 * (`prevTurns`, chronological) so refreshing the newest turns never discards older pages the user
 * already scrolled up to load.
 *
 * Returns `merged` turns with strictly ascending positive `seq` values plus the updated `olderCursor`
 * and `oldestLoadedSeq`.
 */
export function mergePaginatedTailTurns(params: {
  prevTurns: readonly Turn[];
  tailTurns: readonly Turn[];
  tailOlderCursor: string | null;
  prevOlderCursor: string | null;
  prevOldestLoadedSeq: number | null;
}): {
  turns: Turn[];
  olderCursor: string | null;
  oldestLoadedSeq: number | null;
} {
  const { prevTurns, tailTurns, tailOlderCursor, prevOlderCursor, prevOldestLoadedSeq } = params;

  // When the fetched tail already reaches turn 1 (`tailOlderCursor === null`), it is the complete timeline.
  if (tailOlderCursor === null) {
    const startSeq =
      prevTurns.length > 0 && tailTurns.length > 0 && prevTurns[0]!.id === tailTurns[0]!.id
        ? prevTurns[0]!.seq
        : 1;
    const numbered = tailTurns.map((t, i) => ({ ...t, seq: startSeq + i }));
    return {
      turns: numbered,
      olderCursor: null,
      oldestLoadedSeq: numbered[0]?.seq ?? null,
    };
  }

  // Try to anchor the new tail onto an existing turn in `prevTurns` so earlier loaded pages stay intact.
  const firstTailId = tailTurns[0]?.id;
  const anchorIdx = firstTailId ? prevTurns.findIndex((t) => t.id === firstTailId) : -1;
  if (anchorIdx >= 0) {
    const prefix = prevTurns.slice(0, anchorIdx);
    const anchorSeq = prevTurns[anchorIdx]!.seq;
    const numberedTail = tailTurns.map((t, i) => ({ ...t, seq: anchorSeq + i }));
    const merged = [...prefix, ...numberedTail];
    return {
      turns: merged,
      olderCursor: prevOlderCursor ?? tailOlderCursor,
      oldestLoadedSeq: merged[0]?.seq ?? prevOldestLoadedSeq,
    };
  }

  // No overlap (history was compacted/reverted or jumped past the cached window): replace with the new tail.
  const baseSeq = PAGINATED_BASE_SEQ;
  const numbered = tailTurns.map((t, i) => ({ ...t, seq: baseSeq + i }));
  return {
    turns: numbered,
    olderCursor: tailOlderCursor,
    oldestLoadedSeq: numbered[0]?.seq ?? null,
  };
}

/**
 * Guards an outgoing `Snapshot` / `TimelineSlice` turn array against exceeding the RPC frame byte budget.
 * Always keeps at least the newest turn; trims oldest turns first and flips `has_more = true`.
 */
export function boundTurnsByBytes(
  turns: readonly Turn[],
  hasMore: boolean,
  maxBytes = MAX_TIMELINE_SLICE_BYTES,
): { turns: Turn[]; has_more: boolean } {
  if (turns.length <= 1 || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { turns: [...turns], has_more: hasMore };
  }
  const sizes = turns.map((t) => Buffer.byteLength(JSON.stringify(t), "utf8"));
  let total = sizes.reduce((sum, n) => sum + n, 0);
  if (total <= maxBytes) {
    return { turns: [...turns], has_more: hasMore };
  }
  let start = 0;
  while (start < turns.length - 1 && total > maxBytes) {
    total -= sizes[start]!;
    start += 1;
  }
  return {
    turns: turns.slice(start),
    has_more: true,
  };
}
