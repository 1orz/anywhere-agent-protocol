import { randomUUID } from 'node:crypto';

import type { ClaudeSdk } from '../src/adapter.js';

export type Msg = Record<string, unknown>;

class Feed<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<{ resolve: (r: IteratorResult<T>) => void; reject: (err: unknown) => void }> = [];
  private closed = false;
  private failure: unknown;
  private failed = false;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value, done: false });
    else this.items.push(value);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true });
  }

  fail(err: unknown): void {
    if (this.closed) return;
    this.failed = true;
    this.failure = err;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter.reject(err);
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) {
          if (this.failed) return Promise.reject(this.failure);
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
    };
  }
}

export type PromptHandler = (query: FakeQuery, user: Msg) => void | Promise<void>;

/** Scripted stand-in for one `claude` process behind `query()`: records control calls and answers each prompt through a handler. */
export class FakeQuery {
  readonly feed = new Feed<Msg>();
  readonly calls: string[] = [];
  readonly prompts: Msg[] = [];
  interrupted = false;
  closed = false;
  private started = false;

  constructor(
    readonly options: Record<string, unknown>,
    prompt: unknown,
    private readonly handler: PromptHandler,
  ) {
    void this.consume(prompt);
  }

  private async consume(prompt: unknown): Promise<void> {
    if (typeof prompt === 'string' || !prompt || !(Symbol.asyncIterator in (prompt as object))) return;
    for await (const user of prompt as AsyncIterable<Msg>) {
      this.prompts.push(user);
      if (!this.started) {
        this.started = true;
        this.emit({ type: 'system', subtype: 'init', uuid: randomUUID(), permissionMode: this.options.permissionMode ?? 'default' });
      }
      await this.handler(this, user);
    }
  }

  emit(message: Msg): void {
    this.feed.push(message);
  }

  fail(err: unknown): void {
    this.feed.fail(err);
  }

  /** An assistant text reply followed by a successful result for the prompt it answers. */
  reply(user: Msg, text: string): void {
    this.emit({ type: 'assistant', uuid: randomUUID(), parent_tool_use_id: null, message: { content: [{ type: 'text', text }] } });
    this.emit({
      type: 'result',
      subtype: 'success',
      uuid: randomUUID(),
      result: text,
      user_message_uuid: user.uuid,
      total_cost_usd: 0.001,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<Msg> {
    return this.feed[Symbol.asyncIterator]();
  }

  /** Delays the catalog's init answer, so tests can list sessions before the models are known. */
  initDelayMs = 0;
  initAccount: Record<string, unknown> = { email: 'tester@example.com' };

  async initializationResult(): Promise<Msg> {
    if (this.initDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.initDelayMs));
    return {
      commands: [{ name: 'review', description: 'Review code', argumentHint: '[path]' }],
      models: [
        { value: 'default', displayName: 'Default', description: 'Recommended', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
        { value: 'smart', resolvedModel: 'claude-sonnet-5-5', displayName: 'Smart', description: 'Best for hard tasks', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
        { value: 'fast', displayName: 'Fast', description: 'Quick answers' },
      ],
      account: this.initAccount,
      claude_code_version: '9.9.9',
    };
  }

  async interrupt(): Promise<void> {
    this.calls.push('interrupt');
    this.interrupted = true;
  }

  async setModel(model?: string): Promise<void> {
    this.calls.push(`setModel:${model}`);
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.calls.push(`setPermissionMode:${mode}`);
  }

  async applyFlagSettings(settings: Msg): Promise<void> {
    this.calls.push(`applyFlagSettings:${JSON.stringify(settings)}`);
  }

  async rewindFiles(uuid: string): Promise<{ canRewind: boolean }> {
    this.calls.push(`rewindFiles:${uuid}`);
    return { canRewind: true };
  }

  async stopTask(taskId: string): Promise<void> {
    this.calls.push(`stopTask:${taskId}`);
  }

  async getContextUsage(): Promise<{ totalTokens: number; maxTokens: number }> {
    return { totalTokens: 1234, maxTokens: 200000 };
  }

  close(): void {
    this.closed = true;
    this.feed.close();
  }
}

export interface StoredSession {
  id: string;
  cwd: string;
  title?: string;
  messages: Msg[];
  modified?: number;
  /** When the session file was created; `listSessions` reports it as `createdAt`. */
  createdAt?: number;
  /** First real user prompt; Claude omits it on a session that begins with a compaction summary. */
  firstPrompt?: string;
  /** The latest user prompt, which Claude records after every turn and `listSessions` puts in `summary`. */
  lastPrompt?: string;
  /** User-set session tag, as `listSessions` reports it. */
  tag?: string;
}

/** In-memory `ClaudeSdk`: sessions live in a map, every `query()` becomes a recorded FakeQuery. */
export class FakeSdk {
  readonly queries: FakeQuery[] = [];
  readonly sessions = new Map<string, StoredSession>();
  readonly renamed: Array<{ id: string; title: string }> = [];
  readonly tagged: Array<{ id: string; tag: string | null }> = [];
  readonly deleted: string[] = [];
  readonly archived: string[] = [];
  readonly unarchived: string[] = [];
  readonly forks: Array<{ id: string; upToMessageId?: string; title?: string }> = [];
  handler: PromptHandler = (query, user) => query.reply(user, 'ok');
  /** Applied to every query's init answer (see FakeQuery.initDelayMs). */
  initDelayMs = 0;
  initAccount: Record<string, unknown> = { email: 'tester@example.com' };

  addSession(session: StoredSession): void {
    this.sessions.set(session.id, { modified: Date.now(), ...session });
  }

  last(): FakeQuery {
    const q = this.queries[this.queries.length - 1];
    if (!q) throw new Error('No query was started');
    return q;
  }

  readonly api = {
    query: (params: { prompt: unknown; options?: Record<string, unknown> }) => {
      const q = new FakeQuery(params.options ?? {}, params.prompt, (query, user) => this.handler(query, user));
      q.initDelayMs = this.initDelayMs;
      q.initAccount = this.initAccount;
      this.queries.push(q);
      return q;
    },
    listSessions: async () =>
      [...this.sessions.values()].map((s) => ({
        sessionId: s.id,
        // As the SDK does: the custom (or AI) title, else the latest prompt, else the first one.
        summary: s.title || s.lastPrompt || s.firstPrompt || 'Untitled',
        ...(s.title ? { customTitle: s.title } : {}),
        ...(s.firstPrompt !== undefined ? { firstPrompt: s.firstPrompt } : {}),
        ...(s.tag !== undefined ? { tag: s.tag } : {}),
        lastModified: s.modified ?? Date.now(),
        ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
        cwd: s.cwd,
      })),
    getSessionMessages: async (id: string) => this.sessions.get(id)?.messages ?? [],
    getSessionInfo: async (id: string) => {
      const s = this.sessions.get(id);
      return s ? { sessionId: s.id, summary: s.title ?? 'Untitled', lastModified: s.modified ?? Date.now(), cwd: s.cwd } : undefined;
    },
    renameSession: async (id: string, title: string) => {
      this.renamed.push({ id, title });
      const s = this.sessions.get(id);
      if (s) s.title = title;
    },
    tagSession: async (id: string, tag: string | null) => {
      this.tagged.push({ id, tag });
      const s = this.sessions.get(id);
      if (s) s.tag = tag ?? undefined;
    },
    deleteSession: async (id: string) => {
      this.deleted.push(id);
      this.sessions.delete(id);
    },
    archiveSession: async (id: string) => {
      this.archived.push(id);
    },
    unarchiveSession: async (id: string) => {
      this.unarchived.push(id);
    },
    forkSession: async (id: string, options?: { upToMessageId?: string; title?: string; dir?: string }) => {
      this.forks.push({ id, ...(options?.upToMessageId ? { upToMessageId: options.upToMessageId } : {}), ...(options?.title ? { title: options.title } : {}) });
      const src = this.sessions.get(id);
      const sessionId = randomUUID();
      const cut = options?.upToMessageId ? src?.messages.findIndex((m) => m.uuid === options.upToMessageId) ?? -1 : -1;
      this.addSession({
        id: sessionId,
        cwd: src?.cwd ?? '/tmp',
        ...(options?.title ? { title: options.title } : {}),
        messages: src ? (cut >= 0 ? src.messages.slice(0, cut + 1) : [...src.messages]) : [],
      });
      return { sessionId };
    },
    listSubagents: async () => [] as string[],
    getSubagentMessages: async () => [] as Msg[],
  };

  get sdk(): ClaudeSdk {
    return this.api as unknown as ClaudeSdk;
  }
}

export function userMsg(uuid: string, text: string): Msg {
  return { type: 'user', uuid, parent_tool_use_id: null, message: { role: 'user', content: text } };
}

export function assistantMsg(uuid: string, text: string): Msg {
  return { type: 'assistant', uuid, parent_tool_use_id: null, message: { content: [{ type: 'text', text }] } };
}
