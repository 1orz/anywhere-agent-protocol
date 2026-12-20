import type { ForkHistory } from "./fork-history.js";
import { createHash } from "node:crypto";
import { AapError, type AapSessionEngine, type ContentPart, type FormField, type Interaction } from "@anywhere-labs/aap";

const METHOD = "request_user_input_async";
const REPLY_START = "<send_user_message_question_reply>";
const REPLY_END = "</send_user_message_question_reply>";
const MESSAGE_PREFIX = "codex_async_input_";

export function questionForm(fields: FormField[]): Pick<Interaction, "role" | "title" | "actions"> {
  return {
    role: "question",
    title: fields.length === 1 ? fields[0]!.label : "Codex has questions",
    actions: [
      { id: "submit", kind: "form", label: "Answer", fields, submit_label: "Submit" },
      { id: "decline", kind: "button", label: "Skip" },
    ],
  };
}

function messageId(callId: string): string {
  return MESSAGE_PREFIX + createHash("sha256").update(callId).digest("hex").slice(0, 32);
}

function interactionId(callId: string): string {
  return "int_" + messageId(callId);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Codex uses the same call id on the raw function call and the projected agentMessage. */
function question(item: any, turnId: string): Interaction | undefined {
  let callId: unknown;
  let questions: unknown;
  if (item?.type === "agentMessage") {
    callId = item.id;
    questions = item.questions;
  } else if (item?.type === "function_call" && item.name === METHOD) {
    callId = item.call_id ?? item.callId;
    try {
      const args = typeof item.arguments === "string" ? JSON.parse(item.arguments) : item.arguments;
      questions = args?.questions;
    } catch {
      return;
    }
  }
  if (!nonempty(callId) || !Array.isArray(questions) || !questions.length) return;
  const fields: FormField[] = [];
  for (const q of questions) {
    if (!nonempty(q?.title)) return;
    const options = q.options ?? [];
    if (!Array.isArray(options) || !options.every(nonempty)) return;
    fields.push({
      id: JSON.stringify([METHOD, callId, fields.length]),
      label: q.title,
      required: true,
      input: options.length
        ? { type: "single_select", allow_custom: true, options: options.map((label) => ({ label, value: label })) }
        : { type: "text" },
    });
  }
  const timestamp = new Date(item.completedAtMs ?? item.startedAtMs ?? Date.now());
  return {
    id: interactionId(callId),
    ...(turnId ? { turn_id: turnId } : {}),
    item_id: callId,
    blocking: false,
    ...questionForm(fields),
    created_at: Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : new Date().toISOString(),
    ext: { "codex/method": METHOD },
  };
}

/** Only unwrap a complete, well-formed Codex reply. Leave ordinary user text and quoted examples alone. */
function parseReply(text: string): { ids: Set<string>; text: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(REPLY_START) || !trimmed.endsWith(REPLY_END)) return;
  try {
    const replies = JSON.parse(trimmed.slice(REPLY_START.length, -REPLY_END.length));
    if (!Array.isArray(replies) || !replies.length) return;
    const ids = new Set<string>();
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const reply of replies) {
      if (!nonempty(reply?.questionItemId) || !nonempty(reply.question) || !nonempty(reply.answer)) return;
      if (seen.has(reply.questionItemId)) return;
      seen.add(reply.questionItemId);
      const identity = JSON.parse(reply.questionItemId);
      if (!Array.isArray(identity) || identity.length !== 3 || identity[0] !== METHOD ||
          !nonempty(identity[1]) || !Number.isSafeInteger(identity[2]) || identity[2] < 0) return;
      ids.add(interactionId(identity[1]));
      lines.push(`${reply.question}\n\n> ${reply.answer}`);
    }
    return { ids, text: lines.join("\n\n") };
  } catch {
    return;
  }
}

export function displayParts(parts: ContentPart[]): ContentPart[] {
  const first = parts[0];
  if (parts.length !== 1 || first?.type !== "text") return parts;
  const reply = parseReply(first.text);
  return reply ? [{ type: "text", text: reply.text }] : parts;
}

function encodeReply(fields: FormField[], input: unknown): string {
  const values = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const replies = fields.map(({ id, label }) => {
    const answer = values[id];
    if (!nonempty(answer)) throw new AapError("invalid_argument", "Answer each question before submitting");
    return { questionItemId: id, question: label, answer };
  });
  return `${REPLY_START}\n${JSON.stringify(replies)}\n${REPLY_END}\n`;
}

/** These questions arrive as messages and remain open across turn boundaries. */
export class AsyncQuestions {
  private readonly closed = new Set<string>();
  private readonly submitting = new Set<string>();

  constructor(
    private readonly engine: AapSessionEngine,
    private readonly sessionId: string,
    private readonly hasReceipt?: (sessionId: string, interactionId: string) => boolean,
    private readonly history?: ForkHistory,
  ) {}

  owns(id: string) { return id.startsWith("int_" + MESSAGE_PREFIX); }

  reset(turns: readonly any[]) {
    for (const form of this.engine.getInteractions(this.sessionId)) {
      if (this.owns(form.id)) this.engine.closeInteraction(this.sessionId, form.id);
    }
    this.closed.clear();
    this.restore(turns);
  }

  /** Removes pending async questions belonging to reverted turns without re-reading full history. */
  dropForTurns(removedTurnIds: ReadonlySet<string>): void {
    for (const form of this.engine.getInteractions(this.sessionId)) {
      if (this.owns(form.id) && (!form.turn_id || removedTurnIds.has(form.turn_id))) {
        this.engine.closeInteraction(this.sessionId, form.id);
      }
    }
  }

  private show(form: Interaction, replay = false): void {
    if (this.history?.inheritedItem(form.turn_id, form.item_id, replay)) return;
    if (this.closed.has(form.id) || this.engine.getInteraction(this.sessionId, form.id)) return;
    if (this.hasReceipt?.(this.sessionId, form.id)) {
      this.closed.add(form.id);
      return;
    }
    this.engine.putInteraction(this.sessionId, form);
  }

  private close(id: string): void {
    this.closed.add(id);
    if (this.engine.getInteraction(this.sessionId, id)) this.engine.closeInteraction(this.sessionId, id);
  }

  observe(item: any, turnId: string): void {
    if (item?.type === "userMessage") {
      const part = item.content?.length === 1 ? item.content[0] : undefined;
      if (part?.type !== "text" || typeof part.text !== "string") return;
      for (const id of parseReply(part.text)?.ids ?? []) this.close(id);
      return;
    }
    const form = question(item, turnId);
    if (form) this.show(form);
  }

  /** Collect replies before opening any forms, including answers in later turns outside the requested page. */
  restore(turns: readonly any[]): void {
    const forms = new Map<string, Interaction>();
    for (const turn of turns) {
      for (const item of turn.items ?? []) {
        if (item?.type === "userMessage") this.observe(item, turn.id);
        else {
          const form = question(item, turn.id);
          if (form) forms.set(form.id, form);
        }
      }
    }
    // History may omit items (summary/notLoaded). Only a reply or an explicit dismissal closes a live form.
    for (const form of forms.values()) this.show(form, true);
  }

  async respond(
    id: string, action: string, input: unknown,
    send: (clientMsgId: string, text: string) => Promise<unknown>,
  ): Promise<{ resolved: true }> {
    const form = this.engine.getInteraction(this.sessionId, id);
    if (this.closed.has(id) || this.submitting.has(id)) {
      throw new AapError("interaction_closed", "This question has already been handled");
    }
    const submit = form?.actions.find((a) => a.kind === "form");
    if (!form?.item_id || !submit || form.ext?.["codex/method"] !== METHOD) {
      throw new AapError("not_found", "Question not found");
    }
    if (action === submit.id) {
      const text = encodeReply(submit.fields, input);
      this.submitting.add(id);
      try {
        await send(messageId(form.item_id), text);
      } finally {
        this.submitting.delete(id);
      }
    } else if (action !== "decline") {
      throw new AapError("invalid_argument", `Unknown action: ${action}`);
    }
    this.close(id);
    return { resolved: true };
  }
}

export function isAsyncQuestion(id: string): boolean {
  return id.startsWith("int_" + MESSAGE_PREFIX);
}
