import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import type { ContentPart, Snapshot, Turn } from "@anywhere-labs/aap";
import { byteFields, bytes } from "./wire.js";

// The append-only transcript may include discarded turns or only a fork's
// suffix. Read a single consistent SQLite snapshot of the active branch.
function withSteps<T>(root: string, app: string, id: string, read: (db: DatabaseSync, track: string) => T) {
  if (!id || /[/\\\0]/.test(id)) return;
  const file = join(root, app, "conversations", id + ".db");
  let db: DatabaseSync | undefined;
  try {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return;
    db = new DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN");
    const meta = db.prepare("SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 2").all();
    const track = meta[0]?.trajectory_id;
    if (meta.length === 1 && meta[0]?.cascade_id === id && typeof track === "string" && track) return read(db, track);
  } catch {
    // Unavailable, busy, old or incompatible database: use the normal server replay.
  } finally { db?.close(); }
}

function text(data: Buffer | undefined, field: number) {
  return bytes(data, field)?.toString("utf8");
}

function userParts(input: Buffer) {
  const parts: ContentPart[] = [];
  const body = text(input, 2) || Array.from(byteFields(input, 3), item => text(item, 1) ?? "").join("");
  if (body) parts.push({ type: "text", text: body });
  for (const media of byteFields(input, 9)) {
    const uri = text(media, 5) || text(media, 25);
    const path = uri?.startsWith("file:") ? fileURLToPath(uri) : uri;
    if (path && isAbsolute(path)) parts.push({ type: "attachment", path, media_type: text(media, 1) });
  }
  return parts;
}

// A short read-only preview for cold watches, never a source of session
// settings, permissions, resumability or write targets. Only decode visible
// user/assistant text and local media, skipping tool results and model state.
export function loadingPreview(root: string, app: string, id: string, maxTurns: number, header: Snapshot): Snapshot | undefined {
  if (!Number.isSafeInteger(maxTurns) || maxTurns <= 0) return;
  return withSteps(root, app, id, (db, track) => {
    const last = db.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
    if (typeof last !== "number" || last < 500) return;
    const rows = db.prepare(`
      SELECT idx, step_type, step_format, status,
        CASE WHEN length(step_payload) <= 1048576 THEN step_payload END AS payload
      FROM steps WHERE idx > ? AND step_type IN (14, 15) ORDER BY idx DESC
    `).iterate(last - 1500);
    const turns: Turn[] = [];
    let replies: Array<{ id: string; text: string }> = [];
    let total = 0;
    for (const row of rows) {
      if (row.step_format !== 0 || !(row.payload instanceof Uint8Array)) return;
      total += row.payload.length;
      if (total > 8 << 20) break;
      const data = Buffer.from(row.payload.buffer, row.payload.byteOffset, row.payload.byteLength);
      const stable = track + ":" + row.idx;
      if (row.step_type === 15) {
        const reply = bytes(data, 20);
        if (!reply) return;
        const body = text(reply, 1);
        if (body) replies.push({ id: stable, text: body });
        continue;
      }
      const input = bytes(data, 19);
      if (!input) return;
      const parts = userParts(input);
      if (!parts.length) break;
      const seq = Number(row.idx) + 1;
      turns.push({
        id: "preview_" + seq, seq, status: "completed", started_at: header.session.updated_at,
        items: [
          { type: "user", id: stable, stable_id: stable, seq: 0, parts },
          ...replies.reverse().map((reply, i) => ({
            type: "message" as const, id: reply.id, stable_id: reply.id, seq: i + 1,
            parts: [{ type: "text" as const, text: reply.text }],
          })),
        ],
      });
      replies = [];
      if (turns.length >= Math.min(3, maxTurns)) break;
    }
    if (!turns.length) return;
    const session = header.session;
    for (const cap of Object.values(session.capabilities)) {
      if (cap?.available) { cap.available = false; cap.reason = "loading"; }
    }
    session.actions = [];
    session.commands = [];
    session.selections = [];
    session.turn_count = turns.length;
    return { ...header, epoch: "preview_" + header.epoch, load: { state: "loading" as const },
      turns: turns.reverse(), has_more: false };
  });
}

// PROD_UI preserves update_steps call IDs but omits argumentsJson. Look up
// only matching calls from the same trajectory, never an older transcript.
export function checklistArguments(root: string, app: string, id: string, track: string, calls: Map<number, string>) {
  if (!calls.size) return;
  return withSteps(root, app, id, (db, storedTrack) => {
    if (storedTrack !== track) return;
    const query = db.prepare(`SELECT step_payload FROM steps WHERE idx=? AND step_format=0
      AND step_type=132 AND status=3 AND length(step_payload)<=1048576`);
    for (const [index, expected] of calls) {
      const payload = query.get(index)?.step_payload;
      if (!(payload instanceof Uint8Array)) continue;
      const tool = bytes(bytes(Buffer.from(payload), 5), 4);
      if (text(tool, 1) !== expected || text(tool, 2) !== "update_steps") continue;
      const raw = text(tool, 3);
      if (!raw) continue;
      const args = JSON.parse(raw);
      if (Array.isArray(args?.steps)) return { id: expected, args };
    }
  });
}

type ReplayUser = { idx: number; text?: string; media: ContentPart[] };

// agy acp emits one unlabelled text chunk per user step, omits media-only
// inputs and replays some errors as assistant text with a step-N messageId.
// Only enrich a matching replay, never guess a position after a mismatch.
export function acpReplayIndex(root: string, app: string, id: string) {
  return withSteps(root, app, id, db => {
    const users: ReplayUser[] = [];
    const errors = new Set<string>();
    let total = 0;
    for (const row of db.prepare(`
      SELECT idx, step_type, step_format,
        CASE WHEN length(step_payload) <= 1048576 THEN step_payload END AS payload
      FROM steps WHERE step_type IN (14, 17) ORDER BY idx LIMIT 4097
    `).iterate()) {
      if (row.step_format !== 0 || !(row.payload instanceof Uint8Array)) return;
      total += row.payload.length;
      if (total > 24 << 20 || users.length >= 4096) return;
      if (row.step_type === 17) {
        errors.add("step-" + row.idx);
        continue;
      }
      const input = bytes(Buffer.from(row.payload), 19);
      if (!input) return;
      const parts = userParts(input);
      if (!parts.length) continue;
      users.push({ idx: Number(row.idx), text: parts.find(p => p.type === "text")?.text,
        media: parts.filter(p => p.type === "attachment") });
    }
    let cursor = 0;
    return {
      errors,
      consume(body?: string, nextId?: string) {
        const current = users[cursor];
        if (!current) return;
        if (body === undefined) {
          if (current.text || nextId !== "step-" + (current.idx + 1)) return;
        } else if (body !== current.text) {
          cursor = users.length;
          return;
        }
        cursor++;
        return current;
      },
    };
  });
}

/** Respect max_turns as an upper bound. Keep each turn intact, including
 * its diffs. A single large last turn may exceed the soft byte budget. */
export function boundWatchSnapshot(snapshot: Snapshot) {
  let size = 0;
  for (let i = snapshot.turns.length - 1; i >= 0; i--) {
    size += Buffer.byteLength(JSON.stringify(snapshot.turns[i]));
    if (size > 1024 * 1024) {
      const start = Math.min(i + 1, snapshot.turns.length - 1);
      if (start > 0) return { ...snapshot, turns: snapshot.turns.slice(start), has_more: true };
      break;
    }
  }
  return snapshot;
}
