import type { AgyRequestHandler } from "../jsonrpc.js";
import type { Payload } from "./connect.js";

const confirmation = new Set(["runCommand", "openBrowserUrl", "runExtensionCode", "executeBrowserJavascript",
  "captureBrowserScreenshot", "clickBrowserPixel", "browserAction", "openBrowserSetup", "confirmBrowserSetup",
  "sendCommandInput", "readUrlContent", "mcp", "approvalInteraction"]);

export async function respond(
  ask: AgyRequestHandler, sessionId: string, tool: Payload, request: Payload, signal: AbortSignal,
): Promise<Payload | undefined> {
  const ctx = { id: tool.toolCallId, signal };
  const { permission, askQuestion, elicitation } = request;
  const key = Object.keys(request).find(name => confirmation.has(name));
  if (request.deploy) {
    const options: Payload[] = request.deploy.deployTargetOptions ?? [];
    if (!options.length) return { deploy: { cancel: true } };
    const reply = await ask("elicitation/create", {
      sessionId, message: "Choose a deployment target", toolCallId: tool.toolCallId,
      requestedSchema: { type: "object", required: ["target"], properties: {
        target: { type: "string", title: "Deploy to", enum: options.map((_, i) => String(i)),
          enumNames: options.map(o => [o.deploymentProvider, o.providerTeamSlug, o.domain, o.isSandbox ? "Sandbox" : "Production"].filter(Boolean).join(" / ")) },
        subdomain: { type: "string", title: "Subdomain" },
      } },
    }, ctx) as Payload;
    const target = reply.content?.target;
    const deployTarget = typeof target === "string" && /^\d+$/.test(target) ? options[Number(target)] : undefined;
    return { deploy: reply.action === "accept" && deployTarget
      ? { deployTarget, subdomain: reply.content.subdomain } : { cancel: true } };
  }
  if (permission || key || request.filePermission) {
    const scopes: string[] = permission?.approvalScopeFilter ?? [];
    const permits = (scope: string) => !scopes.length || scopes.includes("PERMISSION_SCOPE_" + scope);
    const once = permits("ONCE");
    const persist = permission && permits("CONVERSATION") &&
      permission.persistSuggestionType !== "PERSIST_SUGGESTION_TYPE_BLOCKED";
    const reply = await ask("session/request_permission", {
      sessionId, title: permission?.actionDescription || request.filePermission?.absolutePathUri || tool.title, toolCall: tool,
      description: [permission?.reason, permission?.resource?.action, permission?.resource?.target,
        permission?.shellName, persist && permission.suggestedPersistPattern, request.filePermission?.blockReason, key]
        .filter(Boolean).join("\n"),
      options: [
        ...(once ? [{ optionId: "allow", kind: "allow_once", name: "Allow once" }] : []),
        ...(persist ? [{ optionId: "conversation", kind: "allow_always", name: "Allow for this conversation" }] : []),
        { optionId: "deny", kind: "reject_once", name: "Deny" },
        ...(permission ? [{ optionId: "deny_instruction", kind: "reject_once", name: "Deny with instructions" }] : []),
      ],
    }, ctx) as Payload;
    const selected = reply?.outcome;
    if (selected?.outcome !== "selected") return;
    const conversation = !!persist && selected.optionId === "conversation";
    const allow = conversation || (once && selected.optionId === "allow");
    if (key) return { [key]: { confirm: allow } };
    if (request.filePermission) return { filePermission: {
      allow, scope: "PERMISSION_SCOPE_ONCE", absolutePathUri: request.filePermission.absolutePathUri,
    } };
    return { permission: {
      allow, scope: conversation ? "PERMISSION_SCOPE_CONVERSATION" : "PERMISSION_SCOPE_ONCE",
      sandboxOverride: false,
      ...(selected.optionId === "deny_instruction" && selected.instruction?.trim()
        ? { userDenyInstruction: selected.instruction.trim() } : {}),
    } };
  }
  if (askQuestion?.questions?.length) {
    const questions: Payload[] = askQuestion.questions;
    const properties = Object.fromEntries(questions.map((q, i) => {
      const options: Payload[] = q.options ?? [];
      const entry = { type: "string", ...(options.length ? {
        enum: options.map(o => o.id), enumNames: options.map(o => o.text),
      } : {}) };
      return ["q" + i, { title: q.question, ...(q.isMultiSelect && options.length ? { type: "array", items: entry } : entry) }];
    }));
    const required = Object.keys(properties);
    for (const [i, q] of questions.entries()) {
      if (q.options?.length) Object.assign(properties, { ["q" + i + "_other"]: { type: "string" } });
    }
    const reply = await ask("elicitation/create", {
      sessionId, toolCallId: tool.toolCallId, message: tool.title,
      requestedSchema: { type: "object", properties, required },
    }, ctx) as Payload;
    if (reply?.action !== "accept") return { askQuestion: { cancelled: true } };
    const responses = questions.map((q, i) => {
      const answer = reply.content?.["q" + i];
      const ids = (Array.isArray(answer) ? answer : [answer]).filter(a => typeof a === "string" && a.length);
      const known = (id: string) => q.options?.some((o: Payload) => o.id === id);
      const selectedOptionIds = ids.filter(known);
      const writeInResponse = reply.content?.["q" + i + "_other"] ?? ids.filter(id => !known(id)).join(", ");
      return { ...q, selectedOptionIds, writeInResponse, skipped: !selectedOptionIds.length && !writeInResponse };
    });
    return { askQuestion: { responses } };
  }
  if (elicitation) {
    let requestedSchema;
    try {
      if (elicitation.mode === "url") {
        const url = new URL(elicitation.url);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw Error("Invalid URL");
      }
      if (elicitation.requestedSchemaJson) requestedSchema = JSON.parse(elicitation.requestedSchemaJson);
    } catch { return { elicitation: { action: "decline" } }; }
    const reply = await ask("elicitation/create", {
      sessionId, toolCallId: tool.toolCallId, message: elicitation.message, mode: elicitation.mode,
      url: elicitation.url, requestedSchema,
    }, ctx) as Payload;
    return { elicitation: { action: reply.action, ...(reply.content ? { contentJson: JSON.stringify(reply.content) } : {}) } };
  }
}
