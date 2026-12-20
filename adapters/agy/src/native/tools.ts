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
      : data.result;
  return {
    name: "generic",
    kind: genericKind(info),
    title,
    ...(locations.length ? { locations } : {}),
    rawInput: terminal ? { command: terminal.command } : data,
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
    case "runCommand":
      return card("execute", data.commandLine || data.proposedCommandLine || data.command,
        { output: data.combinedOutput?.full ?? data.combinedOutputSnapshot?.full,
          stdout: data.stdoutOutput?.full ?? data.stdout, stderr: data.stderrOutput?.full ?? data.stderr,
          exitCode: data.exitCode, timedOut: data.timedOut }, at(data.cwd));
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
    case "searchWeb": return card("search", data.query, data.summary ?? data.webDocuments);
    case "readUrlContent": return card("fetch", data.url, data.webDocument ?? data.resolvedUrl, at(data.contentPath));
    case "mcp":
    case "mcpTool": return card("mcp", [data.serverName, data.toolCall?.name].filter(Boolean).join(" · "),
      data.resultString ?? data.progressMessage ?? data.resultUri);
    case "codeAction":
      return { ...card("edit", data.description || diffs?.[0]?.path, data.actionResult,
        diffs?.map(d => ({ path: d.path }))), content: diffs };
    default: return card("other", data.commandLine ?? data.absolutePathUri ?? name,
      data.output ?? data.result, at(data.absolutePathUri));
  }
}
