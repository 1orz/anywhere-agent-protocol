import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { CallOptions, ContentPart, Interaction, Snapshot } from '@anywhere-labs/aap';

import { ClaudeAgentAdapter, resolveClaudeCodeExecutable, type ClaudeAdapterOptions } from '../src/adapter.js';
import { FakeSdk, assistantMsg, userMsg } from './fake-sdk.js';

const ctx: CallOptions = { signal: new AbortController().signal };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const text = (value: string): ContentPart[] => [{ type: 'text', text: value }];

async function waitFor<T>(read: () => T | Promise<T>, ok: (v: T) => boolean, label = 'condition', timeoutMs = 2000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Harness {
  adapter: ClaudeAgentAdapter;
  fake: FakeSdk;
  cwd: string;
}

async function setup(options: Partial<ClaudeAdapterOptions> = {}): Promise<Harness> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-adapter-')));
  const fake = new FakeSdk();
  const adapter = await ClaudeAgentAdapter.connect({ defaultCwd: root, sdk: fake.sdk, claudeConfigDir: path.join(root, "config"), env: { ANTHROPIC_MODEL: "", CLAUDE_CODE_EFFORT_LEVEL: "" }, ...options });
  cleanups.push(async () => {
    await adapter.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { adapter, fake, cwd: root };
}

/** Adds a stored session after connect and makes the adapter notice it (an unknown id forces a rescan). */
async function addDisk(h: Harness, session: Parameters<FakeSdk['addSession']>[0]): Promise<void> {
  h.fake.addSession(session);
  await h.adapter.getSession({ session_id: session.id }, ctx);
}

const snapshot = (h: Harness, id: string): Promise<Snapshot> => h.adapter.getSnapshot({ session_id: id }, ctx);

async function idle(h: Harness, id: string): Promise<Snapshot> {
  return waitFor(() => snapshot(h, id), (s) => s.session.status === 'idle' && s.turns.length > 0 && s.turns.every((t) => t.status !== 'running'), 'idle session');
}

describe('ClaudeAgentAdapter — catalog', () => {
  it('gives sessions listed before the catalog loaded their model picker once it arrives', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-adapter-')));
    const fake = new FakeSdk();
    fake.initDelayMs = 50;
    fake.addSession({ id: 's-early', cwd: root, title: 'Early', firstPrompt: 'hi', messages: [] });
    const adapter = await ClaudeAgentAdapter.connect({ defaultCwd: root, sdk: fake.sdk });
    cleanups.push(async () => {
      await adapter.close();
      rmSync(root, { recursive: true, force: true });
    });
    const { session } = await adapter.getSession({ session_id: 's-early' }, ctx);
    assert.ok(session.selections.some((s) => s.id === 'model'), 'model picker present');
  });

  it('publishes the agent and offers model, effort and mode before a session exists', async () => {
    const { adapter, cwd } = await setup();
    const { agents } = await adapter.getAgents({}, ctx);
    assert.equal(agents[0]!.id, 'claude');
    assert.equal(agents[0]!.status, 'ready');
    assert.equal(agents[0]!.version, '9.9.9');

    const insp = await adapter.inspectContext({ cwd }, ctx);
    const ids = insp.selections.map((s) => s.id);
    assert.deepEqual(ids, ['model', 'effort', 'mode']);
    assert.equal(insp.commands[0]!.name, 'review');
    const model = insp.selections.find((s) => s.id === 'model')!;
    assert.deepEqual((model.options ?? []).map((o) => o.value), ['default', 'smart', 'fast']);
    // The version comes from the wire id, so the menu never shows a bare family name.
    assert.deepEqual((model.options ?? []).map((o) => o.label), ['Default', 'Sonnet 5.5', 'Fast']);
    assert.equal(model.value, 'default');
    assert.equal(insp.selections.find(s => s.id === 'effort')?.value, undefined);

    const fast = await adapter.inspectContext({ cwd, draft_selections: { model: 'fast' } }, ctx);
    assert.deepEqual(fast.selections.map((s) => s.id), ['model', 'mode']);
    assert.equal(fast.selections.find((s) => s.id === 'model')!.value, 'fast');
  });
});

describe('ClaudeAgentAdapter — sessions', () => {
  it('creates a session and runs the first prompt with the chosen model and mode', async () => {
    const h = await setup();
    const { session, send_result } = await h.adapter.createSession(
      {
        cwd: h.cwd,
        selections: { model: 'fast', mode: 'acceptEdits' },
        initial_send: { client_msg_id: 'c1', parts: text('hello') },
      },
      ctx,
    );
    assert.equal(send_result?.outcome, 'started');
    const snap = await idle(h, session.id);
    assert.equal(snap.turns.length, 1);
    assert.deepEqual(snap.turns[0]!.items.map((i) => i.type), ['user', 'message']);

    const opts = h.fake.queries.find((q) => q.options.sessionId === session.id)!.options;
    assert.equal(opts.model, 'fast');
    assert.equal(opts.permissionMode, 'acceptEdits');
    assert.equal(opts.enableFileCheckpointing, true);
    assert.equal(snap.session.usage?.cost_usd, 0.001);
  });

  it('lists sessions found on disk and filters by a symlinked cwd', async () => {
    const h = await setup();
    await addDisk(h, { id: 's-disk', cwd: h.cwd, title: 'From disk', messages: [userMsg('u1', 'hi'), assistantMsg('a1', 'yo')] });
    const all = await h.adapter.getSessions({}, ctx);
    assert.ok(all.sessions.some((s) => s.id === 's-disk'));
    const link = path.join(os.tmpdir(), `claude-link-${process.pid}`);
    const { symlinkSync, unlinkSync } = await import('node:fs');
    symlinkSync(h.cwd, link);
    cleanups.push(() => unlinkSync(link));
    const filtered = await h.adapter.getSessions({ cwd: link }, ctx);
    assert.ok(filtered.sessions.some((s) => s.id === 's-disk'));
  });

  it('titles a listed session by its first prompt, not the latest one', async () => {
    const h = await setup();
    const born = Date.now() - 60_000;
    await addDisk(h, {
      id: 's-title',
      cwd: h.cwd,
      firstPrompt: 'Fix the login bug',
      lastPrompt: 'thanks',
      createdAt: born,
      modified: born,
      messages: [userMsg('u1', 'Fix the login bug'), assistantMsg('a1', 'done'), userMsg('u2', 'thanks'), assistantMsg('a2', 'np')],
    });
    const title = async () => (await h.adapter.getSession({ session_id: 's-title' }, ctx)).session;
    assert.equal((await title()).title, 'Fix the login bug');

    // Continued outside the adapter: Claude records a newer latest prompt, which must not rename the conversation.
    const stored = h.fake.sessions.get('s-title')!;
    stored.lastPrompt = 'one more thing';
    stored.modified = born + 30_000;
    await addDisk(h, { id: 's-rescan-1', cwd: h.cwd, messages: [] });
    const continued = await title();
    assert.equal(continued.title, 'Fix the login bug');
    assert.equal(continued.updated_at, new Date(born + 30_000).toISOString());

    // A custom or AI title still wins.
    stored.title = 'Login fix';
    stored.modified = born + 50_000;
    await addDisk(h, { id: 's-rescan-2', cwd: h.cwd, messages: [] });
    assert.equal((await title()).title, 'Login fix');
  });

  it('keeps the title of a session without a first prompt when its latest prompt changes', async () => {
    const h = await setup();
    const born = Date.now() - 60_000;
    await addDisk(h, { id: 's-nofirst', cwd: h.cwd, lastPrompt: 'Carry on with the refactor', createdAt: born, modified: born, messages: [] });
    const title = async () => (await h.adapter.getSession({ session_id: 's-nofirst' }, ctx)).session.title;
    assert.equal(await title(), 'Carry on with the refactor');

    const stored = h.fake.sessions.get('s-nofirst')!;
    stored.lastPrompt = 'ok';
    stored.modified = born + 30_000;
    await addDisk(h, { id: 's-rescan-3', cwd: h.cwd, messages: [] });
    assert.equal(await title(), 'Carry on with the refactor');
  });

  it('rebuilds the timeline of a stored session', async () => {
    const h = await setup();
    await addDisk(h, { id: 's1', cwd: h.cwd, messages: [userMsg('u1', 'first'), assistantMsg('a1', 'one'), userMsg('u2', 'second'), assistantMsg('a2', 'two')] });
    const snap = await snapshot(h, 's1');
    assert.equal(snap.turns.length, 2);
    assert.equal(snap.turns[1]!.id, 'u2');
  });

  it('renames and deletes through the SDK', async () => {
    const h = await setup();
    await addDisk(h, { id: 's1', cwd: h.cwd, messages: [userMsg('u1', 'x'), assistantMsg('a1', 'y')] });
    const renamed = await h.adapter.renameSession({ session_id: 's1', title: 'New name' }, ctx);
    assert.equal(renamed.session.title, 'New name');
    assert.deepEqual(h.fake.renamed, [{ id: 's1', title: 'New name' }]);
    await h.adapter.deleteSession({ session_id: 's1' }, ctx);
    assert.deepEqual(h.fake.deleted, ['s1']);
  });
});

describe('ClaudeAgentAdapter — compaction', () => {
  async function folded(): Promise<{ h: Harness; configRoot: string }> {
    const configRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-config-')));
    cleanups.push(() => rmSync(configRoot, { recursive: true, force: true }));
    const h = await setup({ claudeConfigDir: configRoot });
    const projectDir = path.join(configRoot, 'projects', '-project');
    mkdirSync(projectDir, { recursive: true });
    const createdAt = Date.now() - 60_000;
    h.fake.addSession({
      id: 's-host',
      cwd: h.cwd,
      title: 'Folded',
      createdAt,
      modified: createdAt + 1_000,
      firstPrompt: 'first',
      messages: [userMsg('u1', 'first'), assistantMsg('a1', 'one')],
    });
    h.fake.addSession({
      id: 's-cont',
      cwd: h.cwd,
      title: 'Folded',
      createdAt: createdAt + 30_000,
      modified: createdAt + 30_000,
      messages: [userMsg('u2', 'This session is being continued from a previous conversation'), assistantMsg('a2', 'two')],
    });
    writeFileSync(
      path.join(projectDir, 's-cont.jsonl'),
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } })}\n`,
    );
    // An unknown id forces a rescan, which folds the continuation into the conversation it continues.
    await h.adapter.getSession({ session_id: 's-host' }, ctx);
    return { h, configRoot };
  }

  it('lists a compacted conversation once, under the original id, and resumes the newest transcript', async () => {
    const { h } = await folded();
    const all = await h.adapter.getSessions({ cwd: h.cwd }, ctx);
    const foldedSessions = all.sessions.filter((s) => s.title === 'Folded');
    assert.equal(foldedSessions.length, 1);
    assert.equal(foldedSessions[0]!.id, 's-host');
    assert.equal(foldedSessions[0]!.native_session_id, 's-cont');

    // The continuation's transcript is the conversation, and the pre-compaction id still resolves to it.
    const snap = await h.adapter.getSnapshot({ session_id: 's-host' }, ctx);
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.turns[0]!.id, 'u2');
    const viaOld = await h.adapter.getSession({ session_id: 's-cont' }, ctx);
    assert.equal(viaOld.session.id, 's-host');

    await h.adapter.send({ session_id: 's-host', client_msg_id: 'c9', parts: text('next') }, ctx);
    assert.equal(h.fake.last().options.resume, 's-cont');
  });

  it('renames and deletes every transcript of the folded conversation', async () => {
    const { h } = await folded();
    await h.adapter.renameSession({ session_id: 's-host', title: 'Renamed' }, ctx);
    assert.deepEqual(h.fake.renamed.map((r) => r.id).sort(), ['s-cont', 's-host']);
    await h.adapter.deleteSession({ session_id: 's-host' }, ctx);
    assert.deepEqual(h.fake.deleted.sort(), ['s-cont', 's-host']);
  });

  it('folds an untitled continuation by the latest prompt and keeps the first prompt as the title', async () => {
    const configRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-config-')));
    cleanups.push(() => rmSync(configRoot, { recursive: true, force: true }));
    const h = await setup({ claudeConfigDir: configRoot });
    const projectDir = path.join(configRoot, 'projects', '-project');
    mkdirSync(projectDir, { recursive: true });
    const createdAt = Date.now() - 60_000;
    h.fake.addSession({
      id: 's-host',
      cwd: h.cwd,
      firstPrompt: 'first',
      lastPrompt: 'latest',
      createdAt,
      modified: createdAt + 1_000,
      messages: [userMsg('u1', 'first'), assistantMsg('a1', 'one')],
    });
    h.fake.addSession({
      id: 's-cont',
      cwd: h.cwd,
      lastPrompt: 'latest',
      createdAt: createdAt + 30_000,
      modified: createdAt + 30_000,
      messages: [userMsg('u2', 'This session is being continued from a previous conversation'), assistantMsg('a2', 'two')],
    });
    writeFileSync(
      path.join(projectDir, 's-cont.jsonl'),
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } })}\n`,
    );
    await h.adapter.getSession({ session_id: 's-host' }, ctx);

    const all = await h.adapter.getSessions({ cwd: h.cwd }, ctx);
    assert.deepEqual(all.sessions.map((s) => s.id), ['s-host']);
    assert.equal(all.sessions[0]!.native_session_id, 's-cont');
    assert.equal(all.sessions[0]!.title, 'first');
  });

  it('does not merge same-titled sessions that are not compaction continuations', async () => {
    const h = await setup();
    await addDisk(h, { id: 's-a', cwd: h.cwd, title: 'Same', messages: [userMsg('u1', 'a')] });
    await addDisk(h, { id: 's-b', cwd: h.cwd, title: 'Same', messages: [userMsg('u2', 'b')] });
    const all = await h.adapter.getSessions({ cwd: h.cwd }, ctx);
    assert.equal(all.sessions.filter((s) => s.title === 'Same').length, 2);
  });

  const record = (value: Record<string, unknown>): string => `${JSON.stringify(value)}\n`;

  async function withConfig(): Promise<{ h: Harness; projectDir: string }> {
    const configRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-config-')));
    cleanups.push(() => rmSync(configRoot, { recursive: true, force: true }));
    const h = await setup({ claudeConfigDir: configRoot });
    const projectDir = path.join(configRoot, 'projects', '-project');
    mkdirSync(projectDir, { recursive: true });
    return { h, projectDir };
  }

  it('folds a copied transcript (a resume writes the history to a new session file) into one conversation', async () => {
    const { h, projectDir } = await withConfig();
    const createdAt = Date.now() - 60_000;
    h.fake.addSession({
      id: 's-a',
      cwd: h.cwd,
      title: 'Copied',
      createdAt,
      modified: createdAt + 1_000,
      firstPrompt: 'hello',
      messages: [userMsg('u1', 'hello'), assistantMsg('a1', 'hi')],
    });
    h.fake.addSession({
      id: 's-b',
      cwd: h.cwd,
      title: 'Copied',
      createdAt: createdAt + 30_000,
      modified: createdAt + 30_000,
      firstPrompt: 'hello',
      messages: [],
    });
    // Both files open with the same user message (same uuid): the second is a copy of the first, then continues.
    writeFileSync(
      path.join(projectDir, 's-a.jsonl'),
      record({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }) +
        record({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } }),
    );
    writeFileSync(
      path.join(projectDir, 's-b.jsonl'),
      record({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }) +
        record({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } }) +
        record({ type: 'user', uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: 'again' } }),
    );
    await h.adapter.getSession({ session_id: 's-a' }, ctx);

    const all = await h.adapter.getSessions({ cwd: h.cwd }, ctx);
    const copies = all.sessions.filter((s) => s.title === 'Copied');
    assert.equal(copies.length, 1);
    assert.equal(copies[0]!.id, 's-a');
    assert.equal(copies[0]!.native_session_id, 's-b');

    const snap = await h.adapter.getSnapshot({ session_id: 's-a' }, ctx);
    assert.deepEqual(snap.turns.map((t) => t.id), ['u1', 'u2']);
  });

  it('keeps a fork its own conversation even though it opens with the same user message', async () => {
    const { h, projectDir } = await withConfig();
    const createdAt = Date.now() - 60_000;
    for (const [id, tag, at] of [
      ['s-src', undefined, createdAt],
      ['s-fork', 'aa-fork', createdAt + 30_000],
    ] as const) {
      h.fake.addSession({
        id,
        cwd: h.cwd,
        title: id === 's-fork' ? 'Forked (fork)' : 'Source',
        createdAt: at,
        modified: at,
        firstPrompt: 'hello',
        messages: [],
        ...(tag ? { tag } : {}),
      });
      writeFileSync(
        path.join(projectDir, `${id}.jsonl`),
        record({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }) +
          record({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } }),
      );
    }
    await h.adapter.getSession({ session_id: 's-src' }, ctx);
    const all = await h.adapter.getSessions({ cwd: h.cwd }, ctx);
    assert.equal(all.sessions.filter((s) => s.title === 'Source' || s.title === 'Forked (fork)').length, 2);
  });

  it('hydrates the part before a compaction and shows the summary as a compaction notice', async () => {
    const { h, projectDir } = await withConfig();
    h.fake.addSession({ id: 's-cmp', cwd: h.cwd, title: 'Compacted', firstPrompt: 'hello', messages: [] });
    writeFileSync(
      path.join(projectDir, 's-cmp.jsonl'),
      record({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }) +
        record({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'text', text: 'hi' }] } }) +
        record({ type: 'system', subtype: 'compact_boundary', uuid: 'b1', parentUuid: null, logicalParentUuid: 'a1' }) +
        record({
          type: 'user',
          uuid: 's1',
          parentUuid: 'b1',
          isCompactSummary: true,
          message: {
            role: 'user',
            content: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n- did things',
          },
        }) +
        record({ type: 'user', uuid: 'u2', parentUuid: 's1', message: { role: 'user', content: 'again' } }) +
        record({ type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { content: [{ type: 'text', text: 'sure' }] } }),
    );
    await h.adapter.getSession({ session_id: 's-cmp' }, ctx);

    const snap = await h.adapter.getSnapshot({ session_id: 's-cmp' }, ctx);
    assert.deepEqual(snap.turns.map((t) => t.id), ['u1', 's1', 'u2']);
    const notice = snap.turns[1]!.items.find((item) => item.type === 'notice');
    assert.ok(notice && notice.type === 'notice');
    assert.equal(notice.kind, 'compaction');
    assert.match(String(notice.detail), /did things/);
    assert.ok(!snap.turns[1]!.items.some((item) => item.type === 'user'), 'the summary is not a user message');
  });

  it('estimates a stored conversation\'s context from its last reply and picks the model it ran on', async () => {
    const { h, projectDir } = await withConfig();
    h.fake.addSession({ id: 's-ctx', cwd: h.cwd, title: 'Context', firstPrompt: 'hello', messages: [] });
    writeFileSync(
      path.join(projectDir, 's-ctx.jsonl'),
      record({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }) +
        record({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          message: {
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 10, cache_read_input_tokens: 40000, cache_creation_input_tokens: 2000, output_tokens: 500 },
          },
        }),
    );
    await h.adapter.getSession({ session_id: 's-ctx' }, ctx);
    const snap = await h.adapter.getSnapshot({ session_id: 's-ctx' }, ctx);
    assert.equal(snap.session.usage?.context_used_tokens, 42510);
    assert.equal(snap.session.usage?.context_limit_tokens, 200000);
    assert.equal(snap.session.selections.find((s) => s.id === 'model')?.value, 'smart');
  });

  it('fills the compaction notice with the summary instead of adding a summary message', async () => {
    const h = await setup();
    h.fake.handler = async (q, user) => {
      q.emit({ type: 'system', subtype: 'compact_boundary', uuid: 'b1' });
      q.emit({
        type: 'user',
        uuid: 's1',
        isCompactSummary: true,
        message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n- kept' },
      });
      q.reply(user, 'done');
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('compact') } }, ctx);
    const snap = await idle(h, session.id);
    const notices = snap.turns.flatMap((t) => t.items).filter((item) => item.type === 'notice');
    assert.equal(notices.length, 1);
    const notice = notices[0]!;
    assert.ok(notice.type === 'notice');
    assert.match(String(notice.detail), /kept/);
    const userItems = snap.turns.flatMap((t) => t.items).filter((item) => item.type === 'user');
    assert.ok(!userItems.some((item) => item.type === 'user' && item.parts.some((part) => part.type === 'text' && part.text.includes('continued from'))));
  });

  it('shows live running compaction status from system/status compacting and transitions in-place on compact_boundary', async () => {
    const h = await setup();
    let releaseBoundary!: () => void;
    const gate = new Promise<void>((r) => {
      releaseBoundary = r;
    });
    h.fake.handler = async (q, user) => {
      q.emit({ type: 'system', subtype: 'status', status: 'compacting', uuid: 'st1' });
      await gate;
      q.emit({ type: 'system', subtype: 'status', status: null, uuid: 'st2' });
      q.emit({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'b1',
        compact_metadata: { trigger: 'auto', pre_tokens: 162000, post_tokens: 19500 },
      });
      q.emit({
        type: 'user',
        uuid: 's1',
        isCompactSummary: true,
        message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n- auto compacted cleanly' },
      });
      q.reply(user, 'continuing');
    };

    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('go') } }, ctx);
    const during = await waitFor(
      () => snapshot(h, session.id),
      (s) => s.turns.flatMap((t) => t.items).some((it) => it.type === 'notice' && it.kind === 'compaction' && it.ext?.['aap/status'] === 'running'),
      'running compaction notice',
    );
    const runningNotices = during.turns.flatMap((t) => t.items).filter((it) => it.type === 'notice' && it.kind === 'compaction');
    assert.equal(runningNotices.length, 1);
    const runningId = runningNotices[0]!.id;

    releaseBoundary();
    const snap = await idle(h, session.id);
    const notices = snap.turns.flatMap((t) => t.items).filter((it) => it.type === 'notice' && it.kind === 'compaction');
    assert.equal(notices.length, 1, 'status compacting + compact_boundary + summary must update a single notice in place');
    const finalNotice = notices[0]!;
    assert.ok(finalNotice.type === 'notice');
    assert.equal(finalNotice.id, runningId);
    assert.equal(finalNotice.ext?.['aap/status'], 'completed');
    assert.equal(finalNotice.ext?.['aap/compaction_trigger'], 'auto');
    assert.deepEqual(finalNotice.ext?.['aa/compaction'], { tokens_before: 162000, tokens_after: 19500 });
    assert.match(String(finalNotice.detail), /auto compacted cleanly/);
  });

  it('settles a running compaction notice to failed/cancelled if the turn ends without compact_boundary', async () => {
    const h = await setup();
    let releaseFail!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFail = r;
    });
    h.fake.handler = async (q) => {
      q.emit({ type: 'system', subtype: 'status', status: 'compacting', uuid: 'st1' });
      await gate;
      q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['compaction failed'] });
    };

    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('/compact') } }, ctx);
    await waitFor(
      () => snapshot(h, session.id),
      (s) => s.turns.flatMap((t) => t.items).some((it) => it.type === 'notice' && it.kind === 'compaction' && it.ext?.['aap/status'] === 'running'),
      'running compaction notice before failure',
    );
    releaseFail();
    const snap = await idle(h, session.id);
    const notice = snap.turns.flatMap((t) => t.items).find((it) => it.type === 'notice' && it.kind === 'compaction');
    assert.ok(notice && notice.type === 'notice');
    assert.equal(notice.ext?.['aap/status'], 'failed');
  });
});

describe('ClaudeAgentAdapter — interactions', () => {
  type CanUse = (name: string, input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<{ behavior: string; [k: string]: unknown }>;

  /** A handler that asks permission for one tool, then reports what the adapter decided. */
  function askOnce(h: Harness, tool: string, input: Record<string, unknown>, out: { result?: { behavior: string; [k: string]: unknown } }, extra: Record<string, unknown> = {}) {
    h.fake.handler = async (q, user) => {
      const canUse = q.options.canUseTool as CanUse;
      out.result = await canUse(tool, input, { toolUseID: 'tu_1', signal: new AbortController().signal, ...extra });
      q.reply(user, 'done');
    };
  }

  async function firstInteraction(h: Harness, id: string): Promise<Interaction> {
    const snap = await waitFor(() => snapshot(h, id), (s) => (s.interactions ?? []).length > 0, 'interaction');
    return snap.interactions![0]!;
  }

  it('turns a permission request into an interaction and allows it', async () => {
    const h = await setup();
    const out: { result?: { behavior: string } } = {};
    askOnce(h, 'Write', { file_path: '/x/hello.txt', content: 'hi' }, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('write it') } }, ctx);
    const i = await firstInteraction(h, session.id);
    assert.equal(i.role, 'permission');
    assert.ok(i.actions.some((a) => a.id === 'allow'));
    assert.ok(i.actions.some((a) => a.id === 'deny'));
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'allow' }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'allow');
  });

  it('denies with the reason the person typed', async () => {
    const h = await setup();
    const out: { result?: { behavior: string; message?: string } } = {};
    askOnce(h, 'Bash', { command: 'rm -rf x' }, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('go') } }, ctx);
    const i = await firstInteraction(h, session.id);
    const feedback = i.actions.find((a) => a.id === 'deny_feedback');
    assert.ok(feedback, 'deny with feedback is offered');
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'deny_feedback', input: 'too risky' }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'deny');
    assert.match(String(out.result?.message), /too risky/);
  });

  it('hands the answers of an AskUserQuestion form back to Claude', async () => {
    const h = await setup();
    const out: { result?: { behavior: string; updatedInput?: { answers?: Record<string, string> } } } = {};
    askOnce(h, 'AskUserQuestion', { questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }] }] }, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('ask me') } }, ctx);
    const i = await firstInteraction(h, session.id);
    assert.equal(i.role, 'question');
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'submit', input: { q0: 'Blue' } as never }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'allow');
    assert.deepEqual(out.result?.updatedInput?.answers, { 'Which color?': 'Blue' });
  });

  it('presents a plan for approval and keeps planning when asked to revise', async () => {
    const h = await setup({});
    const out: { result?: { behavior: string; message?: string } } = {};
    askOnce(h, 'ExitPlanMode', { plan: '# Plan\n1. do it' }, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, selections: { mode: 'plan' }, initial_send: { client_msg_id: 'c1', parts: text('plan') } }, ctx);
    const i = await firstInteraction(h, session.id);
    assert.equal(i.role, 'plan_approval');
    assert.match(i.summary ?? '', /do it/);
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'revise', input: 'smaller please' }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'deny');
    assert.match(String(out.result?.message), /smaller please/);
  });

  it('converts MCP onElicitation form & URL requests into interactions and handles elicitation_complete', async () => {
    const h = await setup();
    let formRes: unknown;
    let urlRes: unknown;
    h.fake.handler = async (q, user) => {
      const onElic = q.options.onElicitation as (
        req: Record<string, unknown>,
        opts: { signal: AbortSignal; requestId: string },
      ) => Promise<unknown>;
      assert.equal(typeof onElic, 'function', 'query options must wire onElicitation');
      const ac = new AbortController();
      formRes = await onElic(
        {
          serverName: 'linear',
          mode: 'form',
          message: 'Select issue state',
          requestedSchema: {
            type: 'object',
            properties: {
              state: {
                type: 'string',
                title: 'State',
                oneOf: [
                  { const: 'todo', title: 'Todo' },
                  { const: 'done', title: 'Done' },
                ],
              },
              state_other: { type: 'string', title: 'Other' },
            },
          },
        },
        { signal: ac.signal, requestId: 'req_elic_1' },
      );

      const urlPromise = onElic(
        {
          serverName: 'linear',
          mode: 'url',
          elicitationId: 'elic_url_claude_1',
          url: 'https://linear.app/oauth',
          message: 'Authorize Linear',
        },
        { signal: ac.signal, requestId: 'req_elic_2' },
      );
      await new Promise((r) => setTimeout(r, 15));
      q.emit({
        type: 'system',
        subtype: 'elicitation_complete',
        mcp_server_name: 'linear',
        elicitation_id: 'elic_url_claude_1',
        uuid: 'sys_elic_done',
        session_id: String(q.options.sessionId ?? ''),
      });
      urlRes = await urlPromise;
      q.reply(user, 'all done');
    };

    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: 'c_elic', parts: text('run mcp') } },
      ctx,
    );
    const i = await firstInteraction(h, session.id);
    assert.equal(i.role, 'question');
    const formAct = i.actions.find((a) => a.kind === 'form');
    assert.ok(formAct && formAct.kind === 'form');
    assert.deepEqual(formAct.fields.map((f) => f.id), ['state']);
    await h.adapter.interact(
      { session_id: session.id, interaction_id: i.id, action_id: 'accept', input: { state: 'In Review' } },
      ctx,
    );
    await idle(h, session.id);

    assert.deepEqual(formRes, { action: 'accept', content: { state_other: 'In Review' } });
    assert.deepEqual(urlRes, { action: 'accept' });
    const snap = await h.adapter.getSnapshot({ session_id: session.id }, ctx);
    assert.equal(snap.interactions.length, 0);
  });
});

describe('ClaudeAgentAdapter — turns', () => {
  it('interrupts a running turn and marks it interrupted', async () => {
    const h = await setup();
    h.fake.handler = async (q, user) => {
      let i = 0;
      while (!q.interrupted && i++ < 100) await new Promise((r) => setTimeout(r, 50));
      if (q.interrupted) {
        q.emit({ type: 'result', subtype: 'error_during_execution', uuid: 'r1', user_message_uuid: user.uuid, errors: ['interrupted'] });
      } else {
        q.reply(user, 'done');
      }
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('slow') } }, ctx);
    await new Promise((r) => setTimeout(r, 50));
    await h.adapter.interrupt({ session_id: session.id }, ctx);
    const snap = await waitFor(() => snapshot(h, session.id), (s) => s.turns[0]?.status === 'interrupted', 'interrupted');
    assert.equal(snap.turns[0]!.status, 'interrupted');
    // queries[0] is the catalog probe made on connect; the session's own process comes after it.
    assert.ok(h.fake.queries.some((q) => q.calls.includes('interrupt')));
  });

  it('queues and drains messages after the running turn finishes', async () => {
    const h = await setup();
    let barrier: () => void;
    const gate = new Promise<void>((r) => { barrier = r; });
    h.fake.handler = async (q, user) => { await gate; q.reply(user, 'done'); };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('a') } }, ctx);
    await new Promise((r) => setTimeout(r, 50));
    const queued = await h.adapter.send({ session_id: session.id, client_msg_id: 'c2', parts: text('b'), delivery: 'queue' }, ctx);
    assert.equal(queued.outcome, 'queued');
    barrier!();
    const snap = await waitFor(() => snapshot(h, session.id), (s) => s.turns.length === 2, 'both turns done', 5000);
    assert.equal(snap.turns.length, 2);
  });

  it('uses user, project and local defaults for both the draft and the first SDK query', async () => {
    const h = await setup();
    const user = path.join(h.cwd, 'config');
    const project = path.join(h.cwd, '.claude');
    mkdirSync(user);
    mkdirSync(project);
    writeFileSync(path.join(user, 'settings.json'), JSON.stringify({ model: 'fast', effortLevel: 'high' }));
    const inspect = async () => (await h.adapter.inspectContext({ cwd: h.cwd }, ctx)).selections.map(s => s.value);
    assert.deepEqual(await inspect(), ['fast', 'default']);
    writeFileSync(path.join(project, 'settings.json'), JSON.stringify({ model: 'claude-sonnet-5-5', effortLevel: 'low' }));
    assert.deepEqual(await inspect(), ['smart', 'low', 'default']);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'a', parts: text('hi') } }, ctx);
    assert.deepEqual(session.selections.map(s => s.value), await inspect());
    assert.equal(h.fake.last().options.model, 'smart');
    assert.equal(h.fake.last().options.effort, 'low');
    writeFileSync(path.join(project, 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_MODEL: 'private-model' } }));
    assert.deepEqual(await inspect(), ['private-model', 'default']);
    const custom = await h.adapter.createSession({ cwd: h.cwd }, ctx);
    assert.deepEqual(custom.session.selections.map(s => s.value), await inspect());
    assert.deepEqual((await h.adapter.inspectContext({ cwd: user }, ctx)).selections.map(s => s.value), ['fast', 'default']);
  });

  it('leaves implicit defaults to the SDK and validates all changes against the target model before mutation', async () => {
    const h = await setup();
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'a', parts: text('hi') } }, ctx);
    await idle(h, session.id);
    const q = h.fake.last();
    assert.equal(q.options.model, undefined);
    assert.equal(q.options.effort, undefined);
    const session_id = session.id;
    await h.adapter.setSelections({ session_id, values: { model: 'fast' } }, ctx);
    const before = (await snapshot(h, session_id)).session.selections;
    const calls = q.calls.length;
    await assert.rejects(h.adapter.setSelections({ session_id, values: { model: 'smart', effort: 'bogus' } }, ctx), { code: 'invalid_argument' });
    await assert.rejects(h.adapter.setSelections({ session_id, values: { mode: 'plan', model: 'fast', effort: 'low' } }, ctx), { code: 'invalid_argument' });
    assert.equal(q.calls.length, calls);
    assert.deepEqual((await snapshot(h, session_id)).session.selections, before);
    const result = await h.adapter.setSelections({ session_id, values: { effort: 'low', model: 'smart' } }, ctx);
    assert.deepEqual(result.selections.map(s => s.value), ['smart', 'low', 'default']);
    assert.deepEqual(q.calls.slice(calls), ['setModel:smart', 'applyFlagSettings:{"effortLevel":"low"}']);
    await h.adapter.setSelections({ session_id, values: { thought_level: 'high', model: 'default' } }, ctx);
    assert.deepEqual(q.calls.slice(-2), ['setModel:undefined', 'applyFlagSettings:{"effortLevel":"high"}']);
    q.setPermissionMode = async () => { throw new Error('denied'); };
    await assert.rejects(h.adapter.setSelections({ session_id, values: { model: 'smart', mode: 'plan' } }, ctx), /denied/);
    assert.deepEqual(q.calls.slice(-2), ['setModel:smart', 'setModel:undefined']);
    assert.deepEqual((await snapshot(h, session_id)).session.selections.map(s => s.value), ['default', 'high', 'default']);
  });

  it('switches model and mode via setSelections', async () => {
    const h = await setup();
    const { session } = await h.adapter.createSession({ cwd: h.cwd, selections: { model: 'default' }, initial_send: { client_msg_id: 'c1', parts: text('hi') } }, ctx);
    await new Promise((r) => setTimeout(r, 50));
    await h.adapter.setSelections({ session_id: session.id, values: { model: 'fast', mode: 'auto' } }, ctx);
    const q = h.fake.last();
    assert.ok(q.calls.some((c) => c === 'setModel:fast'));
    assert.ok(q.calls.some((c) => c === 'setPermissionMode:auto'));
  });

  it('rejects sending to a stored session whose working directory no longer exists', async () => {
    const h = await setup();
    const gone = path.join(h.cwd, '.claude', 'worktrees', 'deleted-worktree');
    await addDisk(h, { id: 's-gone', cwd: gone, title: 'Deleted worktree', messages: [userMsg('u1', 'hi'), assistantMsg('a1', 'hello')] });

    // History can still be read even though the worktree is gone.
    const before = await snapshot(h, 's-gone');
    assert.equal(before.turns.length, 1);

    const queriesBefore = h.fake.queries.length;
    await assert.rejects(
      () => h.adapter.send({ session_id: 's-gone', client_msg_id: 'c-gone', parts: text('still there?') }, ctx),
      (err: unknown) => {
        assert.ok(err && typeof err === 'object');
        const e = err as { code?: string; retryable?: boolean; details?: Record<string, unknown>; message?: string };
        assert.equal(e.code, 'invalid_argument');
        assert.equal(e.retryable, false);
        assert.equal(e.details?.reason, 'cwd_not_found');
        assert.equal(e.details?.cwd, gone);
        assert.match(String(e.message), /does not exist/);
        return true;
      },
    );
    assert.equal(h.fake.queries.length, queriesBefore, 'does not spawn a query for a missing cwd');
    const after = await snapshot(h, 's-gone');
    assert.equal(after.turns.length, 1, 'does not leave a dangling turn behind');
  });

  it('logs query pump failures to stderr and records the turn error', async () => {
    const stderr: string[] = [];
    const h = await setup({ onStderr: (line) => stderr.push(line) });
    h.fake.handler = async (q) => {
      q.fail(new Error('boom from sdk'));
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c-err', parts: text('fail') } }, ctx);
    const snap = await idle(h, session.id);
    assert.equal(snap.turns[0]?.status, 'error');
    assert.match(snap.turns[0]?.error?.message ?? '', /boom from sdk/);
    assert.ok(stderr.some((line) => line.includes('boom from sdk')), 'pump failure is logged to onStderr');
  });
});

describe('ClaudeAgentAdapter — fork & rewind', () => {
  it('forks a session at a turn boundary', async () => {
    const h = await setup();
    await addDisk(h, { id: 's1', cwd: h.cwd, messages: [userMsg('u1', 'one'), assistantMsg('a1', 'ONE'), userMsg('u2', 'two'), assistantMsg('a2', 'TWO')] });
    const { session: fork } = await h.adapter.forkSession({ session_id: 's1', upto_turn_id: 'u1', title: 'At turn 1' }, ctx);
    assert.deepEqual(h.fake.forks, [{ id: 's1', upToMessageId: 'a1', title: 'At turn 1' }]);
    const snap = await snapshot(h, fork.id);
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.turns[0]!.id, 'u1');
  });

  it('preflights zero-turn conversation rewind before touching files and preserves files-only rewind', async () => {
    const h = await setup();
    const session_id = 'zero';
    await addDisk(h, { id: session_id, cwd: h.cwd, messages: [userMsg('u1', 'one'), assistantMsg('a1', 'ONE')] });
    const before = await snapshot(h, session_id);
    for (const mode of [undefined, 'conversation', 'both'] as const) {
      await assert.rejects(h.adapter.rewindSession({ session_id, after_turn_id: null, mode }, ctx), { code: 'unsupported_capability' });
    }
    assert.ok(!h.fake.queries.some(q => q.calls.some(c => c.startsWith('rewindFiles:'))));
    const files = await h.adapter.rewindSession({ session_id, after_turn_id: null, mode: 'files' }, ctx);
    assert.equal(files.epoch, before.epoch);
    assert.ok(h.fake.last().calls.includes('rewindFiles:u1'));
    assert.deepEqual((await snapshot(h, session_id)).turns, before.turns);
  });

  it('rewinds only the conversation of a stored session and resumes at the kept message', async () => {
    const h = await setup();
    await addDisk(h, { id: 's1', cwd: h.cwd, messages: [userMsg('u1', 'a'), assistantMsg('a1', 'A'), userMsg('u2', 'b'), assistantMsg('a2', 'B')] });
    const before = await snapshot(h, 's1');
    assert.equal(before.turns.length, 2);
    await h.adapter.rewindSession({ session_id: 's1', after_turn_id: 'u1', mode: 'conversation' }, ctx);
    const after = await snapshot(h, 's1');
    assert.equal(after.turns.length, 1);
    await h.adapter.send({ session_id: 's1', client_msg_id: 'c3', parts: text('retry') }, ctx);
    await idle(h, 's1');
    assert.ok(!h.fake.queries.some((q) => q.calls.some((c) => c.startsWith('rewindFiles:'))), 'conversation mode leaves files alone');
    assert.equal(h.fake.last().options.resumeSessionAt, 'a1');
  });

  it('restores files and the conversation together after turns it ran itself', async () => {
    const h = await setup();
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('first') } }, ctx);
    const one = await idle(h, session.id);
    await h.adapter.send({ session_id: session.id, client_msg_id: 'c2', parts: text('second') }, ctx);
    const two = await waitFor(() => snapshot(h, session.id), (s) => s.turns.length === 2 && s.turns.every((t) => t.status !== 'running'), 'two turns');
    const firstTurn = one.turns[0]!.id;
    const secondTurn = two.turns[1]!.id;
    await h.adapter.rewindSession({ session_id: session.id, after_turn_id: firstTurn, mode: 'both' }, ctx);
    // Files go back to how they were when the dropped turn's prompt arrived.
    assert.ok(h.fake.queries.some((q) => q.calls.includes(`rewindFiles:${secondTurn}`)));
    const after = await snapshot(h, session.id);
    assert.equal(after.turns.length, 1);
    await h.adapter.send({ session_id: session.id, client_msg_id: 'c3', parts: text('retry') }, ctx);
    await idle(h, session.id);
    assert.ok(typeof h.fake.last().options.resumeSessionAt === 'string');
  });

  it('reloads a single idle session from fresh disk messages and rejects busy sessions', async () => {
    const h = await setup();
    await addDisk(h, { id: 's-reload', cwd: h.cwd, messages: [userMsg('u1', 'first'), assistantMsg('a1', 'FIRST')] });
    const before = await snapshot(h, 's-reload');
    assert.equal(before.turns.length, 1);

    // Append a new turn on disk behind the adapter's back.
    await addDisk(h, {
      id: 's-reload',
      cwd: h.cwd,
      messages: [userMsg('u1', 'first'), assistantMsg('a1', 'FIRST'), userMsg('u2', 'second'), assistantMsg('a2', 'SECOND')],
    });
    const res = await h.adapter.runSessionAction({ session_id: 's-reload', action_id: 'reload' }, ctx);
    assert.equal(res.session?.id, 's-reload');
    const after = await snapshot(h, 's-reload');
    assert.notEqual(after.epoch, before.epoch);
    assert.equal(after.turns.length, 2);

    // Reject reload while a turn is running.
    let finish!: () => void;
    h.fake.handler = async () => new Promise<void>((resolve) => { finish = resolve; });
    await h.adapter.send({ session_id: 's-reload', client_msg_id: 'c-busy', parts: text('running') }, ctx);
    await assert.rejects(
      () => h.adapter.runSessionAction({ session_id: 's-reload', action_id: 'reload' }, ctx),
      (err: unknown) => (err as { code?: string })?.code === 'busy',
    );
    finish();
  });
});

describe('ClaudeAgentAdapter — turn completion status & delayed result fallback', () => {
  it('transitions to idle shortly after top-level message_stop(end_turn) and patches usage when delayed result arrives', async () => {
    const h = await setup({ earlyIdleDelayMs: 30 });
    let releaseResult!: () => void;
    const waitResult = new Promise<void>((resolve) => { releaseResult = resolve; });
    h.fake.handler = async (q, user) => {
      const uuid = String((user as { uuid?: string }).uuid ?? '');
      q.emit({ type: 'stream_event', parent_tool_use_id: null, user_message_uuids: [uuid], event: { type: 'message_start', message: { id: 'm1' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } });
      await waitResult;
      q.emit({
        type: 'result',
        subtype: 'success',
        is_error: false,
        user_message_uuids: [uuid],
        total_cost_usd: 0.042,
        usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 12 },
      });
    };

    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c-early-1', parts: text('hi') } }, ctx);
    // Becomes idle quickly via message_stop fallback BEFORE result is released.
    const earlySnap = await idle(h, session.id);
    assert.equal(earlySnap.session.status, 'idle');
    assert.equal(earlySnap.turns[0]?.status, 'completed');
    assert.equal(earlySnap.session.usage?.cost_usd, undefined);

    // Release delayed result -> usage/cost gets patched without error.
    releaseResult();
    const withUsage = await waitFor(
      () => snapshot(h, session.id),
      (s) => s.session.usage?.cost_usd === 0.042 && s.session.usage?.input_tokens === 125 && s.session.usage?.output_tokens === 12,
      'delayed usage patch',
    );
    assert.equal(withUsage.session.status, 'idle');
    assert.equal(withUsage.turns.length, 1);
  });

  it('keeps turn 2 running when turn 1 early-finished and its delayed result arrives after turn 2 starts', async () => {
    const h = await setup({ earlyIdleDelayMs: 25 });
    let releaseTurn1Result!: () => void;
    let releaseTurn2Result!: () => void;
    const wait1 = new Promise<void>((r) => { releaseTurn1Result = r; });
    const wait2 = new Promise<void>((r) => { releaseTurn2Result = r; });
    let turnNum = 0;
    h.fake.handler = async (q, user) => {
      turnNum += 1;
      const uuid = String((user as { uuid?: string }).uuid ?? '');
      if (turnNum === 1) {
        q.emit({ type: 'stream_event', parent_tool_use_id: null, user_message_uuids: [uuid], event: { type: 'message_start', message: { id: 'm1' } } });
        q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
        q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ONE' } } });
        q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } });
        q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } });
        q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } });
        await wait1;
        q.emit({ type: 'result', subtype: 'success', is_error: false, user_message_uuids: [uuid], total_cost_usd: 0.01 });
      } else {
        await wait2;
        q.emit({ type: 'assistant', uuid: 'a2', parent_tool_use_id: null, message: { id: 'm2', content: [{ type: 'text', text: 'TWO' }] } });
        q.emit({ type: 'result', subtype: 'success', is_error: false, user_message_uuids: [uuid], total_cost_usd: 0.02 });
      }
    };

    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c-t1', parts: text('one') } }, ctx);
    await idle(h, session.id);

    // Send turn 2 while turn 1's delayed result has NOT arrived yet.
    await h.adapter.send({ session_id: session.id, client_msg_id: 'c-t2', parts: text('two') }, ctx);
    const duringTurn2 = await snapshot(h, session.id);
    assert.equal(duringTurn2.session.status, 'running');
    assert.equal(duringTurn2.turns.length, 2);

    // Delayed result for turn 1 arrives now: turn 2 MUST remain running!
    releaseTurn1Result();
    await new Promise((r) => setTimeout(r, 60));
    const stillRunning = await snapshot(h, session.id);
    assert.equal(stillRunning.session.status, 'running');
    assert.equal(stillRunning.turns[1]?.status, 'running');

    // Now finish turn 2.
    releaseTurn2Result();
    const done = await idle(h, session.id);
    assert.equal(done.session.status, 'idle');
    assert.equal(done.turns[1]?.status, 'completed');
  });

  it('does not finish early on tool_use stop_reason or subagent message_stop', async () => {
    const h = await setup({ earlyIdleDelayMs: 25 });
    let finish!: () => void;
    const done = new Promise<void>((r) => { finish = r; });
    h.fake.handler = async (q, user) => {
      const uuid = String((user as { uuid?: string }).uuid ?? '');
      // Tool call step with stop_reason = "tool_use"
      q.emit({ type: 'stream_event', parent_tool_use_id: null, user_message_uuids: [uuid], event: { type: 'message_start', message: { id: 'mt1' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool1', name: 'Agent' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'tool_use' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } });
      // Subagent completes with stop_reason = "end_turn" (non-null parent_tool_use_id!)
      q.emit({ type: 'stream_event', parent_tool_use_id: 'tool1', event: { type: 'message_start', message: { id: 'ms1' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: 'tool1', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } });
      q.emit({ type: 'stream_event', parent_tool_use_id: 'tool1', event: { type: 'message_stop' } });
      await done;
      q.emit({ type: 'result', subtype: 'success', is_error: false, user_message_uuids: [uuid] });
    };

    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c-tool', parts: text('use tool') } }, ctx);
    await new Promise((r) => setTimeout(r, 80));
    const snap = await snapshot(h, session.id);
    assert.equal(snap.session.status, 'running', 'must stay running while tool_use / subagent is active');
    finish();
    await idle(h, session.id);
  });

  it('finishes turn cleanly when result arrives with empty user_message_uuids array', async () => {
    const h = await setup({ earlyIdleDelayMs: 500 });
    h.fake.handler = async (q) => {
      q.emit({ type: 'assistant', uuid: 'a-empty', parent_tool_use_id: null, message: { id: 'me1', content: [{ type: 'text', text: 'done' }] } });
      q.emit({ type: 'result', subtype: 'success', is_error: false, user_message_uuids: [] });
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c-empty-arr', parts: text('hi') } }, ctx);
    const snap = await idle(h, session.id);
    assert.equal(snap.session.status, 'idle');
    assert.equal(snap.turns[0]?.status, 'completed');
  });

  it('syncs effort selection after a successful /effort slash command and preserves local_command output on transcript reload', async () => {
    const configRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-config-')));
    cleanups.push(() => rmSync(configRoot, { recursive: true, force: true }));
    const h = await setup({ claudeConfigDir: configRoot });
    const capturedContents: unknown[] = [];
    h.fake.handler = async (q, user) => {
      const content = (user as { message?: { content?: unknown } }).message?.content;
      capturedContents.push(content);
      const firstText = Array.isArray(content) && content[0] && typeof (content[0] as { text?: unknown }).text === 'string'
        ? (content[0] as { text: string }).text
        : '';
      if (firstText === '/effort low') {
        q.emit({
          type: 'assistant',
          uuid: 'a-eff-ok',
          parent_tool_use_id: null,
          message: {
            id: 'm-eff-ok',
            content: [{ type: 'text', text: 'Set effort level to low (this session only)' }],
          },
          local_command_run: { command: 'effort', args: 'low' },
        });
      } else {
        q.emit({
          type: 'assistant',
          uuid: 'a-eff-err',
          parent_tool_use_id: null,
          message: {
            id: 'm-eff-err',
            content: [{ type: 'text', text: 'Invalid argument: bogus. Valid options are: low, high' }],
          },
          local_command_run: { command: 'effort', args: 'bogus' },
        });
      }
      q.emit({ type: 'result', subtype: 'success', is_error: false });
    };

    const { session } = await h.adapter.createSession({ cwd: h.cwd, selections: { effort: 'high' } }, ctx);
    await h.adapter.send(
      {
        session_id: session.id,
        client_msg_id: 'c-eff-ok',
        parts: [],
        command: { id: 'effort', name: 'effort', args: 'low' },
      },
      ctx,
    );
    const afterOk = await idle(h, session.id);
    assert.deepEqual(capturedContents[0], [{ type: 'text', text: '/effort low' }]);
    assert.equal(afterOk.session.selections.find((s) => s.id === 'effort')?.value, 'low');

    await h.adapter.send(
      {
        session_id: session.id,
        client_msg_id: 'c-eff-err',
        parts: [],
        command: { id: 'effort', name: 'effort', args: 'bogus' },
      },
      ctx,
    );
    const afterErr = await idle(h, session.id);
    assert.equal(afterErr.session.selections.find((s) => s.id === 'effort')?.value, 'low');

    // Now verify JSONL transcript hydration keeps `<local-command-stdout>` from `system/local_command` records.
    const projectDir = path.join(configRoot, 'projects', '-local-cmd-proj');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      path.join(projectDir, 's-local-cmd.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u-cmd',
          parentUuid: null,
          isSidechain: false,
          message: {
            role: 'user',
            content: '<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args>low</command-args>',
          },
        }),
        JSON.stringify({
          type: 'system',
          subtype: 'local_command',
          uuid: 'sys-cmd',
          parentUuid: 'u-cmd',
          isSidechain: false,
          content: '<local-command-stdout>Set effort level to low (this session only)</local-command-stdout>',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    await addDisk(h, { id: 's-local-cmd', cwd: h.cwd, messages: [] });
    const reloaded = await snapshot(h, 's-local-cmd');
    assert.equal(reloaded.turns.length, 1);
    assert.equal(reloaded.turns[0]?.items.length, 2);
    assert.deepEqual(reloaded.turns[0]?.items[0]?.type === 'user' ? reloaded.turns[0]?.items[0]?.parts : [], [
      { type: 'text', text: '/effort low' },
    ]);
    assert.deepEqual(reloaded.turns[0]?.items[1]?.type === 'message' ? reloaded.turns[0]?.items[1]?.parts : [], [
      { type: 'text', text: 'Set effort level to low (this session only)' },
    ]);
  });

  it('reads permissions.defaultMode from user and project settings.json for inspectContext and createSession', async () => {
    const configRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-perm-cfg-')));
    cleanups.push(() => rmSync(configRoot, { recursive: true, force: true }));
    writeFileSync(
      path.join(configRoot, 'settings.json'),
      JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }),
      'utf8',
    );
    const h = await setup({ claudeConfigDir: configRoot });
    const inspectedUser = await h.adapter.inspectContext({ cwd: h.cwd }, ctx);
    assert.equal(inspectedUser.selections.find((s) => s.id === 'mode')?.value, 'acceptEdits');

    // Project-local settings override user settings.
    const localClaudeDir = path.join(h.cwd, '.claude');
    mkdirSync(localClaudeDir, { recursive: true });
    writeFileSync(
      path.join(localClaudeDir, 'settings.local.json'),
      JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }),
      'utf8',
    );
    const inspectedLocal = await h.adapter.inspectContext({ cwd: h.cwd }, ctx);
    assert.equal(inspectedLocal.selections.find((s) => s.id === 'mode')?.value, 'bypassPermissions');

    const created = await h.adapter.createSession({ cwd: h.cwd }, ctx);
    assert.equal(created.session.selections.find((s) => s.id === 'mode')?.value, 'bypassPermissions');
  });
  it('offers archive on a stored session and archives it through the SDK', async () => {
    const h = await setup();
    h.fake.addSession({ id: 'sess-archive', cwd: h.cwd, title: 'Archive me', messages: [] });
    await (h.adapter as unknown as { refreshSessions(force: boolean): Promise<void> }).refreshSessions(true);
    const listed = (await h.adapter.getSessions({}, ctx)).sessions.find((s) => s.id === 'sess-archive');
    assert.deepEqual(
      listed?.actions.map((a) => a.id),
      ['archive'],
    );
    const res = await h.adapter.runSessionAction({ session_id: 'sess-archive', action_id: 'archive' }, ctx);
    assert.equal(res.deleted, true);
    assert.deepEqual(h.fake.archived, ['sess-archive']);
    assert.ok(!(await h.adapter.getSessions({}, ctx)).sessions.some((s) => s.id === 'sess-archive'));
  });

  it('resolves Windows npm claude.cmd / extensionless POSIX shims to cli.js or falls back to bundled binary', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-win-exec-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const cliJs = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    mkdirSync(path.dirname(cliJs), { recursive: true });
    writeFileSync(cliJs, '// claude cli\n', 'utf8');

    const cmdShim = path.join(dir, 'claude.cmd');
    writeFileSync(
      cmdShim,
      '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
      'utf8',
    );
    const posixShim = path.join(dir, 'claude');
    writeFileSync(posixShim, '#!/bin/sh\nexec node cli.js "$@"\n', 'utf8');
    const unresolvableCmd = path.join(dir, 'broken.cmd');
    writeFileSync(unresolvableCmd, '@echo off\r\necho nope\r\n', 'utf8');
    const orphanPosix = path.join(dir, 'orphan');
    writeFileSync(orphanPosix, '#!/bin/sh\nexec node missing.js\n', 'utf8');
    const ps1Shim = path.join(dir, 'claude.ps1');
    writeFileSync(ps1Shim, '& node cli.js $args\n', 'utf8');
    const nativeExe = path.join(dir, 'claude.exe');
    writeFileSync(nativeExe, 'MZ', 'utf8');

    assert.equal(resolveClaudeCodeExecutable(cmdShim, { platform: 'win32' }), cliJs);
    assert.equal(resolveClaudeCodeExecutable(unresolvableCmd, { platform: 'win32' }), undefined);
    assert.equal(resolveClaudeCodeExecutable(posixShim, { platform: 'win32' }), nativeExe);
    rmSync(nativeExe);
    assert.equal(resolveClaudeCodeExecutable(posixShim, { platform: 'win32' }), cliJs);
    assert.equal(resolveClaudeCodeExecutable(orphanPosix, { platform: 'win32' }), undefined);
    assert.equal(resolveClaudeCodeExecutable(ps1Shim, { platform: 'win32' }), undefined);
    assert.equal(resolveClaudeCodeExecutable(cliJs, { platform: 'win32' }), cliJs);
    assert.equal(resolveClaudeCodeExecutable(posixShim, { platform: 'darwin' }), posixShim);

    // Newer @anthropic-ai/claude-code ships a native bin/claude.exe behind claude.cmd (no cli.js).
    const nativeDir = mkdtempSync(path.join(os.tmpdir(), 'claude-win-native-shim-'));
    cleanups.push(() => rmSync(nativeDir, { recursive: true, force: true }));
    const npmNativeExe = path.join(nativeDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    mkdirSync(path.dirname(npmNativeExe), { recursive: true });
    writeFileSync(npmNativeExe, 'MZ', 'utf8');
    const nativeCmdShim = path.join(nativeDir, 'claude.cmd');
    writeFileSync(
      nativeCmdShim,
      '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n',
      'utf8',
    );
    const nativePosixShim = path.join(nativeDir, 'claude');
    writeFileSync(nativePosixShim, '#!/bin/sh\nexec "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe" "$@"\n', 'utf8');

    assert.equal(resolveClaudeCodeExecutable(nativeCmdShim, { platform: 'win32' }), npmNativeExe);
    assert.equal(resolveClaudeCodeExecutable(nativePosixShim, { platform: 'win32' }), npmNativeExe);
  });

  it('reports unauthenticated when SDK account is empty and no API key env is present', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-unauth-')));
    const fake = new FakeSdk();
    fake.initAccount = {};
    const adapter = await ClaudeAgentAdapter.connect({
      defaultCwd: root,
      sdk: fake.sdk,
      env: { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '' },
    });
    cleanups.push(async () => {
      await adapter.close();
      rmSync(root, { recursive: true, force: true });
    });

    const { agents } = await adapter.getAgents({}, ctx);
    assert.equal(agents[0]!.auth.status, 'unauthenticated');
    await assert.rejects(() => adapter.authenticate(), /not signed in/i);

    fake.initAccount = { email: 'signed@example.com' };
    const authed = await adapter.authenticate();
    assert.equal(authed.status, 'authenticated');
    assert.equal(authed.account_label, 'signed@example.com');
    const after = await adapter.getAgents({}, ctx);
    assert.equal(after.agents[0]!.auth.status, 'authenticated');
    assert.equal(after.agents[0]!.auth.account_label, 'signed@example.com');
  });
});


void waitFor;
void ({} as Interaction);
