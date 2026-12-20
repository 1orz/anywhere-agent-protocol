import { basename, isAbsolute } from "node:path";
import type { Payload } from "./connect.js";
import { localFolder } from "./trajectory.js";

function genericKind(info: Payload): string {
  const icon = String(info.icon ?? info.aggregationKey ?? "").toLowerCase();
  if (icon === "edit" || icon === "edits") return "edit";
  if (icon === "terminal") return "execute";
  if (icon === "search") return "search";
  if (icon === "description" || icon === "file" || icon === "files" || icon === "folder") return "read";
  if (icon === "globe" || icon === "web" || icon === "link") return "fetch";
  const prefix = String(info.titlePrefix ?? "").toLowerCase();
  if (prefix === "edited" || prefix === "created" || prefix === "wrote") return "edit";
  if (prefix === "ran") return "execute";
  if (prefix === "analyzed" || prefix === "read" || prefix === "listed") return "read";
  if (prefix === "searched" || prefix === "found") return "search";
  return "other";
}

function genericDetails(step: Payload, data: Payload) {
  const info = data.result?.stepRenderInfo;
  const name = step.metadata?.toolCall?.name ?? "generic";
  if (!info || typeof info !== "object") return undefined;
  const locations: Payload[] = [];
  const partTexts: string[] = [];
  for (const part of Array.isArray(info.titleParts) ? info.titleParts : []) {
    if (typeof part?.text === "string" && part.text.trim()) {
      partTexts.push(part.text.trim());
    }
    const fileRef = part?.file ?? part?.fileDiff;
    const filePath = localFolder(fileRef?.uri) ?? (typeof fileRef?.uri === "string" && isAbsolute(fileRef.uri) ? fileRef.uri : undefined);
    if (filePath) {
      locations.push({
        path: filePath,
        ...(typeof fileRef.startLine === "number" ? { line: fileRef.startLine } : {}),
        ...(typeof fileRef.endLine === "number" ? { endLine: fileRef.endLine } : {}),
      });
      const stats = fileRef.diffStats;
      if (stats && (stats.additions || stats.deletions)) {
        const statParts = [
          stats.additions ? `+${stats.additions}` : "",
          stats.deletions ? `-${stats.deletions}` : "",
        ].filter(Boolean);
        partTexts.push(`${basename(filePath)} (${statParts.join(" ")})`);
      } else {
        partTexts.push(basename(filePath));
      }
    }
  }
  const prefix = typeof info.titlePrefix === "string" ? info.titlePrefix.trim() : "";
  const title =
    (typeof info.title === "string" && info.title.trim()) ||
    [prefix, partTexts.join(" ")].filter(Boolean).join(" ") ||
    "generic";
  const blocks = Array.isArray(info.contentBlocks) ? info.contentBlocks : [];
  const terminal = blocks.find((b: Payload) => b?.terminal)?.terminal;
  const output = terminal
    ? {
        command: terminal.command,
        output: terminal.output ?? terminal.combinedOutput,
        exitCode: terminal.exitCode,
      }
    : typeof info.markdown === "string"
      ? info.markdown
      : blocks.find((b: Payload) => typeof b?.markdown === "string")?.markdown ?? data.result?.payload;
  return {
    name,
    kind: name === "write_file" ? "write" : genericKind(info),
    title,
    ...(locations.length ? { locations } : {}),
    rawInput: terminal ? { command: terminal.command, cwd: terminal.cwd } : data.args ?? data.result?.metadata,
    rawOutput: step.error ?? output,
  };
}

export function toolDetails(step: Payload, diffs?: Payload[]) {
  const name = String(step.type ?? "tool").replace(/^CORTEX_STEP_TYPE_/, "").toLowerCase();
  const key = name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  const data = step[key] ?? {};
  const path = (value: unknown) => localFolder(value) ??
    (typeof value === "string" && isAbsolute(value) ? value : undefined);
  const at = (value: unknown) => {
    const file = path(value);
    return file ? [{ path: file, line: data.startLine, endLine: data.endLine }] : undefined;
  };
  const card = (kind: string, title: string, output?: unknown, locations?: Payload[]) => ({
    name, kind, title: title || name, locations, rawInput: data, rawOutput: step.error ?? output,
  });
  switch (key) {
    case "generic":
      return genericDetails(step, data) ?? card("other", data.commandLine ?? data.absolutePathUri ?? name,
        data.output ?? data.result, at(data.absolutePathUri));
    case "runCommand": {
      const { combinedOutput, combinedOutputSnapshot, stdoutOutput, stdout, stderrOutput, stderr, exitCode, timedOut,
        proposedCommandLine, ...input } = data;
      const command = data.commandLine || proposedCommandLine || data.command;
      return { ...card("execute", command, { output: combinedOutput?.full ?? combinedOutputSnapshot?.full,
        stdout: stdoutOutput?.full ?? stdout, stderr: stderrOutput?.full ?? stderr, exitCode, timedOut }, at(data.cwd)),
        rawInput: { ...input, commandLine: command } };
    }
    case "sendCommandInput":
    case "commandStatus":
      return card("execute", data.commandId, data.combinedOutput?.full ?? data.output);
    case "viewFile":
    case "viewFileOutline":
      return card("read", path(data.absolutePathUri) ?? data.absolutePathUri, data.content, at(data.absolutePathUri));
    case "listDirectory":
    case "listDir":
      return card("read", path(data.directoryPathUri) ?? data.directoryPathUri, data.results ?? data.children, at(data.directoryPathUri));
    case "grepSearch":
      return card("search", data.query, data.rawOutput ?? data.results ?? data.grepError, at(data.searchPathUri));
    case "find":
    case "findByName":
      return card("search", data.pattern, data.rawOutput ?? data.truncatedOutput ?? data.findError, at(data.searchDirectory));
    case "searchWeb": return { ...card("search", data.query, data.summary ?? data.webDocuments),
      rawInput: { query: data.query, searchType: data.searchType } };
    case "readUrlContent": return card("fetch", data.url, data.webDocument ?? data.resolvedUrl, at(data.contentPath));
    case "mcp":
    case "mcpTool": return card("mcp", [data.serverName, data.toolCall?.name].filter(Boolean).join(" · "),
      data.resultString ?? data.progressMessage ?? data.resultUri);
    case "askQuestion": {
      const questions: Payload[] = data.questions ?? [];
      const answers = questions.flatMap(q => [
        ...(q.selectedOptionIds ?? []).map((id: string) => q.options?.find((option: Payload) => option.id === id)?.text ?? id),
        ...(q.writeInResponse ? [q.writeInResponse] : []),
      ]);
      return card("other", questions.map(q => q.question).filter(Boolean).join(" · ") || "Question",
        answers.length ? answers.join("\n") : undefined);
    }
    case "codeAction": {
      const edit = data.actionResult?.edit;
      const spec = data.actionSpec;
      const file = path(edit?.absoluteUri ?? spec?.createFile?.path ?? spec?.command?.file?.absoluteUri);
      const kind = edit?.createFile || spec?.createFile ? "write" : "edit";
      const locations = file ? [{ path: file }] : diffs?.map(d => ({ path: d.path }));
      return { ...card(kind, data.description || file || diffs?.[0]?.path || (kind === "write" ? "Write file" : "Edit file"),
        data.actionResult, locations), rawInput: spec ?? { description: data.description }, content: diffs };
    }
    default: return card("other", data.commandLine ?? data.absolutePathUri ?? name,
      data.output ?? data.result, at(data.absolutePathUri));
  }
}
