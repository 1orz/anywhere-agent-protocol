import { isAbsolute } from "node:path";
import type { Payload } from "./connect.js";
import { localFolder } from "./trajectory.js";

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
