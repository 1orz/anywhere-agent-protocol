import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as readline from "node:readline";
import type { Readable, Writable } from "node:stream";

import { AapError } from "./errors.js";
import type { CommandInvocation, DomainError, FormField, ToolItem } from "./schema.js";

// ── Child environment & command utilities ────────────────────────────────────────────────────────────────────

/**
 * Produces a clean environment for spawned agent subprocesses, stripping Electron host
 * variables (`ELECTRON_RUN_AS_NODE`) that would turn child CLIs into plain Node processes.
 */
export function sanitizeChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  overlay?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...(overlay ?? {}) };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/** Strips leading slashes and whitespace from a slash-command name. */
export function normalizeCommandName(name: string): string {
  return name.replace(/^\/+/u, "").trim();
}

/** Formats an AAP `CommandInvocation` as a canonical `/name` or `/name args` prompt line. */
export function formatSlashCommandLine(command: CommandInvocation): string {
  const cleanName = normalizeCommandName(command.name);
  const trimmedArgs = command.args?.trim();
  return trimmedArgs ? `/${cleanName} ${trimmedArgs}` : `/${cleanName}`;
}

// ── Session titles ───────────────────────────────────────────────────────────────────────────────────────────

/** Longest title taken from conversation text, in characters, before it is clipped with an ellipsis. */
export const SESSION_TITLE_MAX_LENGTH = 80;

/** Where a resolved session title came from. */
export type SessionTitleSource = "explicit" | "current" | "derived" | "fallback";

/**
 * What an adapter knows about a session's title, mapped from its agent's own fields. Agents differ in what they store
 * (a rename, an AI title, a thread name, a preview, the first or the latest prompt), but they all fit these slots.
 */
export interface SessionTitleInput {
  /**
   * A title the user or the agent chose: a rename, an AI-generated title, a thread name. It always wins and may change
   * at any time. Only whitespace is normalized, the text is never clipped.
   */
  explicit?: string | null;
  /**
   * The title the session shows now. Without an explicit title it is kept as it is, so a title taken from the
   * conversation never changes once shown, even if the text it came from does. Placeholders and the fallback are not
   * kept.
   */
  current?: string | null;
  /**
   * Text taken from the conversation, best first: the first user prompt, then whatever can stand in for it when it is
   * missing. A value that follows the latest message (such as Claude Code's `lastPrompt`) belongs after the first
   * prompt, never before it.
   */
  derived?: ReadonlyArray<string | null | undefined>;
  /** Titles that only stand in until a real one is known, such as "New conversation". */
  placeholders?: readonly string[];
  /** Shown when nothing else is available, and treated as a placeholder. */
  fallback: string;
  /** Overrides {@link SESSION_TITLE_MAX_LENGTH} for derived titles. */
  maxLength?: number;
}

export interface ResolvedSessionTitle {
  title: string;
  source: SessionTitleSource;
}

function collapseTitleWhitespace(text: string | null | undefined): string {
  return typeof text === "string" ? text.replace(/\s+/gu, " ").trim() : "";
}

/** Collapses whitespace in conversation text and clips it to a title, ending a clipped title with `…`. */
export function clipSessionTitle(text: string, maxLength: number = SESSION_TITLE_MAX_LENGTH): string {
  const one = collapseTitleWhitespace(text);
  return one.length > maxLength ? `${one.slice(0, Math.max(1, maxLength - 1))}…` : one;
}

/**
 * Picks a session's title the same way for every agent: an explicit title first, then the title already shown, then
 * the first usable text from the conversation, then the fallback. Keeping the title already shown is what stops a
 * title derived from the conversation from following the latest message.
 */
export function resolveSessionTitle(input: SessionTitleInput): ResolvedSessionTitle {
  const explicit = collapseTitleWhitespace(input.explicit);
  if (explicit) return { title: explicit, source: "explicit" };
  const current = collapseTitleWhitespace(input.current);
  if (current && current !== collapseTitleWhitespace(input.fallback) && !input.placeholders?.some((p) => collapseTitleWhitespace(p) === current)) {
    return { title: current, source: "current" };
  }
  for (const candidate of input.derived ?? []) {
    const derived = clipSessionTitle(candidate ?? "", input.maxLength);
    if (derived) return { title: derived, source: "derived" };
  }
  return { title: input.fallback, source: "fallback" };
}

// ── Windows executable / npm shim spawning helpers ───────────────────────────────────────────────────────────

const WINDOWS_CMD_EXT_RE = /\.(?:cmd|bat)$/iu;

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Returns true if `filePath` is a POSIX shell script (starts with `#!`), which npm / yarn / pnpm
 * write alongside `.cmd` shims on Windows for Git Bash / Cygwin and which `CreateProcess` cannot run.
 */
export function isWindowsPosixShim(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(2);
    const bytes = readSync(fd, buf, 0, 2, 0);
    return bytes === 2 && buf[0] === 0x23 && buf[1] === 0x21; // "#!"
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

const WINDOWS_CMD_WRAPPER_CALL_RE =
  /^@?(?:call\s+)?(?:"([^"\r\n<>|?*]+?\.(?:cmd|bat))"|([^\s"&|<>^()!?*]+?\.(?:cmd|bat)))\s+%\*$/iu;

const WINDOWS_CMD_WRAPPER_ALLOWED_LINE_RE =
  /^(?:rem(?:\s|$)|::|@?echo\s+(?:on|off)$|:[a-z0-9_.-]+$|@?goto\s+[a-z0-9_.:-]+$|@?call\s+:[a-z0-9_.-]+$|@?setlocal(?:\s+[a-z]+)*$|@?endlocal$|@?exit\s+\/b(?:\s+%errorlevel%|\s+\d+)?$|@?set\s+(?:"\s*)?(?:dp0|_prog|pathext|_ret|node_exe|path)\s*=|where\s+node(?:\.exe)?\s*>nul\s*2>nul\s*\|\|\s*set\s+"?path=)/iu;

/**
 * Follows thin pass-through `.cmd`/`.bat` wrappers that only adjust `PATH` (optional) and forward `%*`
 * to another `.cmd`/`.bat` file (such as Agents Anywhere's `~/.agents-anywhere/tools/bin/*.cmd` wrappers
 * delegating to `node_modules/.bin/*.cmd`). Cycle-safe with max depth 3.
 */
function unwrapWindowsCmdWrapperChain(cmdPath: string, maxDepth = 3): string {
  let current = cmdPath;
  const visited = new Set<string>();
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (!WINDOWS_CMD_EXT_RE.test(current)) break;
    const key = current.toLowerCase();
    if (visited.has(key)) break;
    visited.add(key);

    let content: string;
    try {
      const stat = statSync(current);
      if (!stat.isFile() || stat.size > 64 * 1024) break;
      content = readFileSync(current, "utf8");
    } catch {
      break;
    }

    const dir = path.dirname(current);
    const lines = content.replace(/^\uFEFF/u, "").split(/\r?\n/u);
    let nextTarget: string | undefined;
    let validWrapper = true;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const callMatch = WINDOWS_CMD_WRAPPER_CALL_RE.exec(line);
      if (callMatch) {
        if (nextTarget !== undefined) {
          validWrapper = false;
          break;
        }
        const rawTarget = (callMatch[1] ?? callMatch[2])?.trim();
        if (!rawTarget) {
          validWrapper = false;
          break;
        }
        const expanded = rawTarget.replace(/^(?:%dp0%|%~dp0)[\\/]*/iu, "").replace(/[\\/]+/gu, path.sep);
        const candidate = /^(?:[a-z]:[\\/]|[\\/]{2})/iu.test(rawTarget)
          ? rawTarget.replace(/[\\/]+/gu, path.sep)
          : path.resolve(dir, expanded);
        if (!isRegularFile(candidate)) {
          validWrapper = false;
          break;
        }
        nextTarget = candidate;
        continue;
      }
      if (!WINDOWS_CMD_WRAPPER_ALLOWED_LINE_RE.test(line)) {
        validWrapper = false;
        break;
      }
    }

    if (!validWrapper || !nextTarget) break;
    current = nextTarget;
  }
  return current;
}

/**
 * Resolves a Windows npm / nvm4w / pnpm / yarn / npx / corepack `.cmd` or `.bat` shim to its
 * underlying JavaScript / TypeScript entrypoint (e.g. `node_modules/@anthropic-ai/claude-code/cli.js`
 * or `node_modules/npm/bin/npm-cli.js`), returning the absolute path when the target file exists on disk.
 *
 * Uses a two-pass line-aware resolver so helper scripts assigned earlier in the batch file (such as
 * Node.js's official `npm.cmd` / `npx.cmd` declaring `SET "NPM_PREFIX_JS=%~dp0\...\npm-prefix.js"`
 * before `NPM_CLI_JS` / `NPX_CLI_JS`) are never mistaken for the real `%*` entrypoint.
 * Automatically unwraps thin pass-through `.cmd` wrapper chains (e.g. managed-npm `bin/*.cmd`).
 */
export function resolveWindowsCmdShimToJs(cmdPath: string): string | undefined {
  if (!WINDOWS_CMD_EXT_RE.test(cmdPath)) return undefined;
  const resolvedCmd = unwrapWindowsCmdWrapperChain(cmdPath);
  let content: string;
  try {
    const stat = statSync(resolvedCmd);
    if (!stat.isFile() || stat.size > 64 * 1024) return undefined;
    content = readFileSync(resolvedCmd, "utf8");
  } catch {
    return undefined;
  }
  const dir = path.dirname(resolvedCmd);
  // Matches `"%dp0%\node_modules\...\cli.js"` (npm cmd-shim), `"%~dp0\node_modules\npm\bin\npx-cli.js"`
  // (Node.js npx.cmd / pnpm / yarn / corepack — note `%~dp0` has NO trailing `%`), and forward-slash variants.
  const dp0JsRe = /(?:%dp0%|%~dp0)[\\/]*([^"\r\n<>|?*]+?\.(?:[cm]?js|tsx?|jsx))/giu;
  const resolveDp0Js = (text: string): string | undefined => {
    for (const match of text.matchAll(dp0JsRe)) {
      const rawRel = match[1]?.trim();
      if (!rawRel) continue;
      const normalizedRel = rawRel.replace(/[\\/]+/gu, path.sep);
      const candidate = path.resolve(dir, normalizedRel);
      if (isRegularFile(candidate)) return candidate;
    }
    return undefined;
  };

  const lines = content.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const varToJs = new Map<string, string>();
  const setAssignRe = /^@?set\s+(?:"\s*([a-z_][a-z0-9_]*)\s*=([^"\r\n]+)"|([a-z_][a-z0-9_]*)\s*=\s*([^\r\n]+))$/iu;

  // Pass 1: collect `SET VAR=%~dp0\...\entry.js` bindings without letting later dynamic overrides
  // (e.g. `IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" SET "NPM_CLI_JS=..."`) erase a verified local target.
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^(?:rem(?:\s|$)|::)/iu.test(line)) continue;
    const setMatch = setAssignRe.exec(line);
    if (!setMatch) continue;
    const varName = (setMatch[1] ?? setMatch[3])?.trim().toLowerCase();
    const rhs = (setMatch[2] ?? setMatch[4])?.trim();
    if (!varName || !rhs) continue;
    const resolved = resolveDp0Js(rhs);
    if (resolved) {
      varToJs.set(varName, resolved);
    }
  }

  // Pass 2: inspect non-comment, non-`FOR` lines that forward `%*` to find the actual entrypoint.
  const varRefRe = /%([a-z_][a-z0-9_]*)%/giu;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^(?:rem(?:\s|$)|::|@?for\b)/iu.test(line)) continue;
    if (!/%\*/u.test(line)) continue;
    const direct = resolveDp0Js(line);
    if (direct) return direct;
    for (const refMatch of line.matchAll(varRefRe)) {
      const varName = refMatch[1]?.toLowerCase();
      if (!varName) continue;
      const resolved = varToJs.get(varName);
      if (resolved) return resolved;
    }
  }

  return undefined;
}

/**
 * Resolves known npm JS wrapper scripts that unconditionally spawn a platform-specific native
 * `.exe` binary without `windowsHide: true` (notably `@openai/codex`'s `bin/codex.js` and
 * `@github/copilot`'s `npm-loader.js`) directly to their native `.exe` binary on Windows.
 *
 * Launching the native `.exe` directly avoids an intermediate Node.js wrapper that spawns with
 * `stdio: "inherit"` and no `windowsHide`, eliminating flashing/persistent black console windows
 * on Windows desktop apps while giving the native console binary a proper `CREATE_NO_WINDOW`
 * hidden console session.
 */
export function resolveWindowsNativeExeFromJsLauncher(
  jsEntryPath: string,
  options?: { arch?: string },
): string | undefined {
  const arch = options?.arch ?? process.arch;
  if (arch !== "x64" && arch !== "arm64") return undefined;
  const normalized = jsEntryPath.replace(/\\/gu, "/");

  const searchRoots = (pkgRoot: string): string[] => {
    const roots = new Set<string>();
    const addAncestors = (start: string) => {
      let cur = path.resolve(start);
      for (let i = 0; i < 8; i += 1) {
        roots.add(cur);
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    };
    addAncestors(pkgRoot);
    try {
      addAncestors(realpathSync(pkgRoot));
    } catch {
      // ignore realpath errors
    }
    return [...roots];
  };

  // 1. `@openai/codex` (`bin/codex.js`) -> native `codex.exe`
  if (/(?:^|\/)@openai\/codex\/bin\/codex\.js$/iu.test(normalized)) {
    const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    const pkgName = arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64";
    const pkgRoot = path.resolve(path.dirname(jsEntryPath), "..");
    const relVariants = [
      path.join("vendor", triple, "bin", "codex.exe"),
      path.join("vendor", triple, "codex", "codex.exe"),
    ];
    for (const root of searchRoots(pkgRoot)) {
      for (const rel of relVariants) {
        const hoisted = path.join(root, "node_modules", "@openai", pkgName, rel);
        if (isRegularFile(hoisted)) return hoisted;
      }
    }
    for (const rel of relVariants) {
      const embedded = path.join(pkgRoot, rel);
      if (isRegularFile(embedded)) return embedded;
    }
    return undefined;
  }

  // 2. `@github/copilot` (`npm-loader.js`) -> native `copilot.exe`
  if (/(?:^|\/)@github\/copilot\/npm-loader\.js$/iu.test(normalized)) {
    const pkgName = arch === "arm64" ? "copilot-win32-arm64" : "copilot-win32-x64";
    const pkgRoot = path.dirname(jsEntryPath);
    for (const root of searchRoots(pkgRoot)) {
      const candidate = path.join(root, "node_modules", "@github", pkgName, "copilot.exe");
      if (isRegularFile(candidate)) return candidate;
    }
    return undefined;
  }

  return undefined;
}

const WINDOWS_HIDE_PRELOAD_FILENAME = "win-hide-preload-v1.cjs";
const WINDOWS_HIDE_PRELOAD_SOURCE = `"use strict";
// Agents Anywhere Windows helper: default windowsHide=true for child_process calls
// spawned by background Node.js agent wrappers (e.g. qoder, qwen, codex, copilot)
// unless explicitly opted out via options.windowsHide or AA_ALLOW_CONSOLE_WINDOW=1.
if (
  (process.platform === "win32" || process.env.AA_TEST_FORCE_WINDOWS_HIDE_PRELOAD === "1") &&
  process.env.AA_ALLOW_CONSOLE_WINDOW !== "1"
) {
  const cp = require("node:child_process");
  const mod = require("node:module");
  const util = require("node:util");
  const customPromisify = util.promisify && util.promisify.custom;

  const withHide = (opts) => {
    if (opts == null) return { windowsHide: true };
    if (typeof opts === "object" && !Array.isArray(opts) && opts.windowsHide === undefined) {
      return Object.assign({}, opts, { windowsHide: true });
    }
    return opts;
  };

  const patchSpawnArgs = (args) => {
    const out = Array.prototype.slice.call(args);
    if (out.length === 1) {
      out.push({ windowsHide: true });
    } else if (out.length === 2) {
      if (Array.isArray(out[1])) out.push({ windowsHide: true });
      else out[1] = withHide(out[1]);
    } else if (out.length >= 3) {
      out[2] = withHide(out[2]);
    }
    return out;
  };

  const patchExecFileArgs = (args) => {
    const out = Array.prototype.slice.call(args);
    if (out.length === 1) {
      out.push({ windowsHide: true });
    } else if (out.length === 2) {
      if (typeof out[1] === "function") out.splice(1, 0, { windowsHide: true });
      else if (Array.isArray(out[1])) out.push({ windowsHide: true });
      else out[1] = withHide(out[1]);
    } else if (out.length === 3) {
      if (Array.isArray(out[1])) {
        if (typeof out[2] === "function") out.splice(2, 0, { windowsHide: true });
        else out[2] = withHide(out[2]);
      } else {
        out[1] = withHide(out[1]);
      }
    } else if (out.length >= 4) {
      out[2] = withHide(out[2]);
    }
    return out;
  };

  const patchExecArgs = (args) => {
    const out = Array.prototype.slice.call(args);
    if (out.length === 1) {
      out.push({ windowsHide: true });
    } else if (out.length === 2) {
      if (typeof out[1] === "function") out.splice(1, 0, { windowsHide: true });
      else out[1] = withHide(out[1]);
    } else if (out.length >= 3) {
      out[1] = withHide(out[1]);
    }
    return out;
  };

  const wrap = (name, patcher) => {
    const orig = cp[name];
    if (typeof orig !== "function") return;
    const wrapped = function () {
      return orig.apply(this, patcher(arguments));
    };
    if (customPromisify && typeof orig[customPromisify] === "function") {
      const origCustom = orig[customPromisify];
      Object.defineProperty(wrapped, customPromisify, {
        value: function () {
          return origCustom.apply(this, patcher(arguments));
        },
        configurable: true,
      });
    }
    cp[name] = wrapped;
  };

  wrap("spawn", patchSpawnArgs);
  wrap("spawnSync", patchSpawnArgs);
  wrap("execFile", patchExecFileArgs);
  wrap("execFileSync", patchSpawnArgs);
  wrap("exec", patchExecArgs);
  wrap("execSync", patchExecArgs);

  if (typeof mod.syncBuiltinESMExports === "function") {
    try {
      mod.syncBuiltinESMExports();
    } catch {
      // ignore if unsupported in restricted runtimes
    }
  }
}
`;

let cachedWindowsHidePreloadPath: string | null | undefined;

/**
 * Ensures the idempotent CommonJS preload script that defaults `windowsHide: true` for background
 * Node.js child processes exists on disk and returns its absolute path.
 */
export function ensureWindowsHidePreloadScript(options?: { dir?: string }): string | undefined {
  if (!options?.dir && cachedWindowsHidePreloadPath !== undefined) {
    if (cachedWindowsHidePreloadPath && isRegularFile(cachedWindowsHidePreloadPath)) {
      return cachedWindowsHidePreloadPath;
    }
  }

  const dirs = options?.dir
    ? [options.dir]
    : [path.join(os.homedir(), ".agents-anywhere", "runtime"), path.join(os.tmpdir(), "agents-anywhere-runtime")];

  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const filePath = path.join(dir, WINDOWS_HIDE_PRELOAD_FILENAME);
      let needsWrite = true;
      try {
        if (readFileSync(filePath, "utf8") === WINDOWS_HIDE_PRELOAD_SOURCE) {
          needsWrite = false;
        }
      } catch {
        needsWrite = true;
      }
      if (needsWrite) {
        writeFileSync(filePath, WINDOWS_HIDE_PRELOAD_SOURCE, { encoding: "utf8", mode: 0o600 });
      }
      if (!options?.dir) cachedWindowsHidePreloadPath = filePath;
      return filePath;
    } catch {
      // try next candidate directory
    }
  }
  if (!options?.dir) cachedWindowsHidePreloadPath = null;
  return undefined;
}

const WINDOWS_CMD_SHIM_BOILERPLATE_RE =
  /^(?:rem(?:\s|$)|::|@?echo\s+(?:on|off)$|:[a-z0-9_.-]+$|@?goto\s+[a-z0-9_.:-]+$|@?call\s+:[a-z0-9_.-]+$|@?setlocal(?:\s+[a-z]+)*$|@?endlocal$|@?exit\s+\/b(?:\s+%errorlevel%|\s+\d+)?$|@?set\s+(?:"\s*)?(?:dp0|_prog|pathext|_ret|node_exe)\s*=)/iu;

const WINDOWS_CMD_SHIM_ENDLOCAL_PREFIX_RE =
  /^endlocal\s*&\s*goto\s+#_undefined_#\s+2>nul\s*\|\|\s*title\s+%comspec%\s*&\s*/iu;

const WINDOWS_CMD_EXE_INVOKE_RE =
  /^@?(?:call\s+)?(?:"(?:%dp0%|%~dp0)[\\/]*([^"\r\n<>|?*]+?\.(?:exe|com))"|(?:%dp0%|%~dp0)[\\/]*([^\s"&|<>^()!?*]+?\.(?:exe|com)))\s+%\*$/iu;

/**
 * Resolves a pure pass-through Windows npm / pnpm / yarn / scoop `.cmd` or `.bat` shim that
 * directly forwards `%*` to a native `.exe` / `.com` binary (e.g. `@anthropic-ai/claude-code`'s
 * `claude.cmd` -> `node_modules\@anthropic-ai\claude-code\bin\claude.exe`).
 *
 * Returns `undefined` for JS shims, wrappers with custom `SET` environment variables, extra fixed
 * arguments, I/O redirections, or multi-command batch scripts so those continue to run via `cmd.exe`.
 */
export function resolveWindowsCmdShimToExe(cmdPath: string): string | undefined {
  if (!WINDOWS_CMD_EXT_RE.test(cmdPath)) return undefined;
  const resolvedCmd = unwrapWindowsCmdWrapperChain(cmdPath);
  let content: string;
  try {
    const stat = statSync(resolvedCmd);
    if (!stat.isFile() || stat.size > 64 * 1024) return undefined;
    content = readFileSync(resolvedCmd, "utf8");
  } catch {
    return undefined;
  }
  const dir = path.dirname(resolvedCmd);
  const lines = content.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  let matchedRel: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const stripped = line.replace(WINDOWS_CMD_SHIM_ENDLOCAL_PREFIX_RE, "").trim();
    const invokeMatch = WINDOWS_CMD_EXE_INVOKE_RE.exec(stripped);
    if (invokeMatch) {
      if (matchedRel !== undefined) return undefined;
      const rel = (invokeMatch[1] ?? invokeMatch[2])?.trim();
      if (!rel) return undefined;
      matchedRel = rel;
      continue;
    }
    if (!WINDOWS_CMD_SHIM_BOILERPLATE_RE.test(line)) {
      return undefined;
    }
  }

  if (!matchedRel) return undefined;
  const normalizedRel = matchedRel.replace(/[\\/]+/gu, path.sep);
  const candidate = path.resolve(dir, normalizedRel);
  return isRegularFile(candidate) ? candidate : undefined;
}

export type WindowsPeCheckResult = { valid: true } | { valid: false; reason: string };

/**
 * Performs a fast, spawn-free PE header & section-bounds integrity check on a Windows `.exe`
 * file to detect truncated or corrupted downloads (which otherwise fail with Win32 Error 193 /
 * `ERROR_BAD_EXE_FORMAT`). Returns `{ valid: true }` on transient read errors (`EACCES`/`EBUSY`)
 * so file locks are never misclassified as binary corruption.
 */
export function inspectWindowsPeExecutable(filePath: string): WindowsPeCheckResult {
  let fd: number | undefined;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) {
      return { valid: false, reason: "not a regular file" };
    }
    if (stat.size < 64) {
      return { valid: false, reason: `truncated executable (${stat.size} bytes)` };
    }
    fd = openSync(filePath, "r");
    const dos = Buffer.alloc(64);
    if (readSync(fd, dos, 0, 64, 0) < 64) {
      return { valid: false, reason: `truncated DOS header (${stat.size} bytes)` };
    }
    if (dos[0] !== 0x4d || dos[1] !== 0x5a) {
      return { valid: false, reason: "missing Windows MZ executable header" };
    }
    const peOffset = dos.readUInt32LE(0x3c);
    if (peOffset < 64 || peOffset + 24 > stat.size) {
      return {
        valid: false,
        reason: `invalid or truncated PE header (offset ${peOffset}, file size ${stat.size} bytes)`,
      };
    }
    const coff = Buffer.alloc(24);
    if (readSync(fd, coff, 0, 24, peOffset) < 24) {
      return { valid: false, reason: `truncated PE COFF header (${stat.size} bytes)` };
    }
    if (coff[0] !== 0x50 || coff[1] !== 0x45 || coff[2] !== 0x00 || coff[3] !== 0x00) {
      return { valid: false, reason: "invalid Windows PE signature" };
    }
    const numSections = coff.readUInt16LE(6);
    const sizeOfOptionalHeader = coff.readUInt16LE(20);
    if (numSections === 0) {
      return { valid: false, reason: "PE image has zero sections" };
    }
    if (numSections > 512) {
      return { valid: true };
    }
    const sectionTableOffset = peOffset + 24 + sizeOfOptionalHeader;
    const sectionTableBytes = numSections * 40;
    if (sectionTableOffset + sectionTableBytes > stat.size) {
      return {
        valid: false,
        reason: `truncated PE section table (file size ${stat.size} bytes)`,
      };
    }
    const sections = Buffer.alloc(sectionTableBytes);
    if (readSync(fd, sections, 0, sectionTableBytes, sectionTableOffset) < sectionTableBytes) {
      return {
        valid: false,
        reason: `truncated PE section table (file size ${stat.size} bytes)`,
      };
    }
    for (let i = 0; i < numSections; i += 1) {
      const off = i * 40;
      const sizeOfRawData = sections.readUInt32LE(off + 16);
      const pointerToRawData = sections.readUInt32LE(off + 20);
      if (sizeOfRawData > 0 && pointerToRawData > 0) {
        const sectionEnd = pointerToRawData + sizeOfRawData;
        if (sectionEnd > stat.size) {
          const name = sections
            .subarray(off, off + 8)
            .toString("ascii")
            .replace(/\0+$/u, "");
          return {
            valid: false,
            reason: `truncated PE section ${name || `#${i}`} (expected at least ${sectionEnd} bytes, actual ${stat.size} bytes)`,
          };
        }
      }
    }
    return { valid: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EACCES" || code === "EBUSY" || code === "EPERM" || code === "ENOENT") {
      return { valid: true };
    }
    return { valid: true };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = Object.entries(env).find(([k]) => k.toUpperCase() === "PATHEXT")?.[1] ?? ".COM;.EXE;.BAT;.CMD";
  const out: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (!out.includes(ext)) out.push(ext);
  }
  return out.length > 0 ? out : [".com", ".exe", ".bat", ".cmd"];
}

function resolveWindowsBinaryOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const exts = windowsPathExts(env);
  const lower = name.toLowerCase();
  const hasPathSep = name.includes("\\") || name.includes("/");
  const hasKnownExt = exts.some((ext) => lower.endsWith(ext));

  if (hasPathSep) {
    const resolved = path.resolve(name);
    if (!hasKnownExt) {
      for (const ext of exts) {
        const candidate = `${resolved}${ext}`;
        if (isRegularFile(candidate)) return candidate;
      }
    }
    if (isRegularFile(resolved) && !isWindowsPosixShim(resolved)) return resolved;
    return undefined;
  }

  const pathVar = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const dirs = pathVar.split(";").filter(Boolean);
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    const lowerMap = new Map<string, string>();
    for (const entry of entries) {
      const k = entry.toLowerCase();
      if (!lowerMap.has(k)) lowerMap.set(k, entry);
    }
    const candidates = hasKnownExt ? [lower] : exts.map((ext) => `${lower}${ext}`);
    for (const key of candidates) {
      const actual = lowerMap.get(key);
      if (!actual) continue;
      const full = path.join(dir, actual);
      if (isRegularFile(full)) return full;
    }
  }
  return undefined;
}

function resolveWindowsNodeBinary(env: NodeJS.ProcessEnv, nodeExecPath?: string): string | undefined {
  if (nodeExecPath) return nodeExecPath;
  if (!process.versions.electron) return process.execPath;
  return resolveWindowsBinaryOnPath("node.exe", env);
}

function quoteForCmdExe(token: string): string {
  if (token.length === 0) return '""';
  const escaped = token.replace(/"/gu, '""');
  return /[\s&|<>^%()!"]/u.test(token) ? `"${escaped}"` : escaped;
}

export interface ResolvedWindowsSpawn {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * Resolves a command + argv for safe spawning across platforms, specifically preventing Node 22+
 * `EINVAL` errors on Windows when spawning npm `.cmd`/`.bat` shims or extensionless POSIX shims:
 * 1. Resolves bare commands or extensionless shims preferring `PATHEXT` (never `#!` shell shims).
 * 2. When targeting an npm/pnpm/yarn/npx `.cmd`/`.bat` shim with a JS entrypoint, spawns `node <entry.js> ...args`
 *    directly without `cmd.exe` (clean argv, clean `child.kill()`, zero shell metacharacter injection).
 * 3. When targeting a pass-through `.cmd`/`.bat` shim pointing to a native `.exe`/`.com` binary
 *    (e.g. `@anthropic-ai/claude-code`'s `claude.cmd` -> `bin\claude.exe`), spawns the `.exe` directly
 *    without `cmd.exe` — preventing Windows ShellExecute modal error dialogs ("This app can't run on your PC")
 *    if the underlying binary is truncated or corrupted, and surfacing `ENOEXEC` cleanly.
 * 4. For other `.cmd`/`.bat` batch scripts, delegates to `cmd.exe /d /s /c` with `windowsVerbatimArguments`.
 */
export function resolveWindowsSpawnCommand(
  command: string,
  args: readonly string[] = [],
  options?: {
    platform?: NodeJS.Platform;
    arch?: string;
    env?: NodeJS.ProcessEnv;
    nodeExecPath?: string;
    /**
     * Inject `-r <win-hide-preload-v1.cjs>` when launching a JS `.cmd` shim via Node on Windows
     * so third-party wrappers that omit `windowsHide: true` never flash console windows.
     * Defaults to `true` when actually running on `win32` (and `false` when simulating `platform: "win32"`
     * on POSIX unless explicitly passed `true` or an explicit preload script path).
     */
    windowsHidePreload?: boolean | string;
  },
): ResolvedWindowsSpawn {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args: [...args] };
  }
  const env = options?.env ?? process.env;
  let target = command;

  // If an explicit extensionless path (e.g. legacy `C:\nvm4w\nodejs\codex`) points to a POSIX `#!` shim,
  // or if `command` is a bare name like `npx` / `codex` without extension, resolve via PATHEXT first.
  const lower = target.toLowerCase();
  const hasExplicitExeOrCmd = /\.(?:exe|com|cmd|bat)$/iu.test(lower);
  if (!hasExplicitExeOrCmd) {
    const resolved = resolveWindowsBinaryOnPath(target, env);
    if (resolved) target = resolved;
  }

  if (WINDOWS_CMD_EXT_RE.test(target)) {
    const jsEntry = resolveWindowsCmdShimToJs(target);
    if (jsEntry) {
      const nativeExe = resolveWindowsNativeExeFromJsLauncher(
        jsEntry,
        options?.arch ? { arch: options.arch } : undefined,
      );
      if (nativeExe) {
        return {
          command: nativeExe,
          args: [...args],
        };
      }
      const nodeBinary = resolveWindowsNodeBinary(env, options?.nodeExecPath);
      if (nodeBinary) {
        const preloadOpt = options?.windowsHidePreload;
        const preloadPath =
          typeof preloadOpt === "string"
            ? preloadOpt
            : (preloadOpt ?? process.platform === "win32")
              ? ensureWindowsHidePreloadScript()
              : undefined;
        return {
          command: nodeBinary,
          args: preloadPath ? ["-r", preloadPath, jsEntry, ...args] : [jsEntry, ...args],
        };
      }
      // Inside Electron without a system `node.exe` on PATH, fall through to `cmd.exe` so
      // managed-npm wrappers that point to `.runtime-bin\node.cmd` (`ELECTRON_RUN_AS_NODE=1`) still work.
    }
    const exeEntry = resolveWindowsCmdShimToExe(target);
    if (exeEntry) {
      return {
        command: exeEntry,
        args: [...args],
      };
    }
    const comspec = Object.entries(env).find(([k]) => k.toUpperCase() === "COMSPEC")?.[1] ?? "cmd.exe";
    const cmdLine = [target, ...args].map(quoteForCmdExe).join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }

  return { command: target, args: [...args] };
}

/**
 * Terminates a spawned agent child process and, on Windows, its entire descendant process tree
 * (`taskkill /PID <pid> /T /F`) so `cmd.exe`-wrapped `.cmd`/`.bat` agents never leak grandchild
 * processes after `close()` / `stop()`.
 */
export function killChildProcessTree(
  child: Pick<ChildProcess, "pid" | "killed" | "exitCode" | "kill">,
  options?: {
    signal?: NodeJS.Signals;
    platform?: NodeJS.Platform;
    spawnFn?: (command: string, args: readonly string[], opts: { windowsHide: boolean; stdio: "ignore" }) => { on(event: "error", cb: () => void): unknown };
  },
): void {
  if (child.exitCode !== null) return;
  const platform = options?.platform ?? process.platform;
  if (platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    const runSpawn = options?.spawnFn ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
    try {
      const killer = runSpawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          if (!child.killed) child.kill();
        } catch {
          // ignore
        }
      });
      return;
    } catch {
      // fall through to direct kill
    }
  }
  try {
    child.kill(options?.signal ?? "SIGTERM");
  } catch {
    // ignore already-exited child
  }
}

// ── Bidirectional NDJSON JSON-RPC 2.0 over stdio ─────────────────────────────────────────────────────────────

export type JsonRpcId = number | string;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

const GENERIC_JSONRPC_ERROR_RE = /^(internal error|invalid request|invalid params|server error)\.?$/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function extractJsonRpcErrorDetail(data: unknown): string | undefined {
  if (typeof data === "string") {
    const trimmed = data.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (isRecord(data)) {
    for (const key of ["details", "message", "error"] as const) {
      const val = data[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return undefined;
}

export function formatJsonRpcErrorMessage(err: JsonRpcErrorObject): string {
  const raw = typeof err.message === "string" ? err.message.trim() : "";
  const detail = extractJsonRpcErrorDetail(err.data);
  if (detail && (!raw || GENERIC_JSONRPC_ERROR_RE.test(raw))) {
    return detail;
  }
  return raw || detail || `JSON-RPC error ${err.code}`;
}

export class JsonRpcRemoteError extends Error {
  readonly code: number;
  readonly rawMessage: string;
  readonly data?: unknown;

  constructor(err: JsonRpcErrorObject) {
    super(formatJsonRpcErrorMessage(err));
    this.name = "JsonRpcRemoteError";
    this.code = err.code;
    this.rawMessage = err.message;
    this.data = err.data;
  }
}

export interface JsonRpcReverseRequestContext {
  id: JsonRpcId;
  signal: AbortSignal;
}

export type JsonRpcNotificationHandler = (method: string, params: unknown) => void | Promise<void>;
export type JsonRpcRequestHandler = (
  method: string,
  params: unknown,
  ctx: JsonRpcReverseRequestContext,
) => Promise<unknown>;

export interface StdioJsonRpcOptions {
  /** Human-readable connection label used in error messages (default `"ACP"`). */
  label?: string;
}

export interface StdioJsonRpcSpawnOptions extends StdioJsonRpcOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
}

/**
 * Bidirectional JSON-RPC 2.0 connection over NDJSON stdio streams (shared by ACP and Antigravity adapters).
 * Guarantees: clean child env (no `ELECTRON_RUN_AS_NODE`), `windowsHide: true`, handled spawn errors,
 * drained stderr, and isolated sync/async notification handlers.
 */
export class StdioJsonRpcConnection {
  private nextId = 1;
  private closed = false;
  private readonly label: string;
  private readonly pendingOutbound = new Map<
    JsonRpcId,
    { resolve: (res: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly activeInbound = new Map<JsonRpcId, AbortController>();
  private readonly notificationHandlers = new Set<JsonRpcNotificationHandler>();
  private requestHandler: JsonRpcRequestHandler | null = null;
  private readonly rl: readline.Interface;
  private readonly closeCallbacks = new Set<(reason?: string) => void>();

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly childProcess?: ChildProcess,
    options?: StdioJsonRpcOptions,
  ) {
    this.label = options?.label ?? "ACP";
    this.rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: JsonRpcMessage;
      try {
        parsed = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        return;
      }
      this.dispatchMessage(parsed);
    });

    const handleClose = (reason?: string) => {
      if (this.closed) return;
      this.closed = true;
      const err = new AapError("internal", reason || `${this.label} JSON-RPC connection closed`, {
        retryable: true,
      });
      for (const [, p] of this.pendingOutbound) {
        p.reject(err);
      }
      this.pendingOutbound.clear();
      for (const [, ac] of this.activeInbound) {
        ac.abort();
      }
      this.activeInbound.clear();
      for (const cb of [...this.closeCallbacks]) {
        try {
          cb(reason);
        } catch {
          // isolate listener errors
        }
      }
    };

    this.rl.on("close", () => handleClose(`${this.label} stdio closed`));
    this.input.on("error", (err) => handleClose(`${this.label} input error: ${err.message}`));
    this.output.on("error", (err) => handleClose(`${this.label} output error: ${err.message}`));
    this.childProcess?.on("error", (err) => handleClose(`Failed to spawn ${this.label}: ${err.message}`));
    this.childProcess?.on("exit", (code, signal) =>
      handleClose(`${this.label} exited (${signal ?? `code ${code ?? "?"}`})`),
    );
  }

  get isClosed(): boolean {
    return this.closed;
  }

  static spawn(
    command: string,
    args: readonly string[] = [],
    options?: StdioJsonRpcSpawnOptions,
  ): StdioJsonRpcConnection {
    const label = options?.label ?? "ACP";
    const env = sanitizeChildEnv(process.env, options?.env);
    const resolved = resolveWindowsSpawnCommand(command, args, { env });
    const child = spawn(resolved.command, resolved.args, {
      cwd: options?.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    if (!child.stdout || !child.stdin) {
      throw new AapError("internal", `Failed to open stdio pipes for ${label} command: ${command}`);
    }
    if (child.stderr) {
      if (options?.onStderr) {
        const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
        errRl.on("line", options.onStderr);
      } else {
        // Always drain stderr so noisy agents never block on a full 64 KB pipe buffer.
        child.stderr.resume();
      }
    }
    return new StdioJsonRpcConnection(child.stdout, child.stdin, child, { label });
  }

  onNotification(handler: JsonRpcNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onRequest(handler: JsonRpcRequestHandler): void {
    this.requestHandler = handler;
  }

  onClose(cb: (reason?: string) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => cb(`${this.label} connection closed`));
      return () => undefined;
    }
    this.closeCallbacks.add(cb);
    return () => this.closeCallbacks.delete(cb);
  }

  private writeJson(msg: unknown): void {
    if (this.closed) {
      throw new AapError("internal", `${this.label} connection is closed`, { retryable: true });
    }
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  private dispatchMessage(msg: JsonRpcMessage): void {
    if (!isRecord(msg) || msg.jsonrpc !== "2.0") return;

    if (!("method" in msg) && ("result" in msg || "error" in msg)) {
      const resp = msg as JsonRpcResponse;
      if (resp.id === null) return;
      const pending = this.pendingOutbound.get(resp.id);
      if (!pending) return;
      this.pendingOutbound.delete(resp.id);
      if ("error" in resp) {
        pending.reject(new JsonRpcRemoteError((resp as JsonRpcFailure).error));
      } else {
        pending.resolve(resp.result);
      }
      return;
    }

    if ("method" in msg && typeof msg.method === "string" && "id" in msg && msg.id !== undefined && msg.id !== null) {
      void this.handleInboundRequest(msg as JsonRpcRequest);
      return;
    }

    if ("method" in msg && typeof msg.method === "string") {
      const notif = msg as JsonRpcNotification;
      if (notif.method === "$/cancel_request" || notif.method === "$/cancelRequest") {
        const params = isRecord(notif.params) ? notif.params : {};
        const reqId = (params.id ?? params.requestId) as JsonRpcId | undefined;
        if (reqId !== undefined) {
          const ac = this.activeInbound.get(reqId);
          if (ac) {
            this.activeInbound.delete(reqId);
            ac.abort();
          }
        }
        return;
      }
      for (const handler of [...this.notificationHandlers]) {
        try {
          const res = handler(notif.method, notif.params) as unknown;
          if (res && typeof (res as Promise<unknown>).catch === "function") {
            void (res as Promise<unknown>).catch(() => undefined);
          }
        } catch {
          // Isolate notification handler failures so an unexpected agent update cannot crash the host process.
        }
      }
    }
  }

  private async handleInboundRequest(req: JsonRpcRequest): Promise<void> {
    if (!this.requestHandler) {
      this.writeJson({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Method not supported: ${req.method}` },
      });
      return;
    }

    const ac = new AbortController();
    this.activeInbound.set(req.id, ac);
    try {
      const result = await this.requestHandler(req.method, req.params, {
        id: req.id,
        signal: ac.signal,
      });
      if (!this.closed) {
        this.writeJson({ jsonrpc: "2.0", id: req.id, result });
      }
    } catch (err) {
      if (!this.closed) {
        const code = err instanceof JsonRpcRemoteError ? err.code : -32603;
        const message =
          err instanceof JsonRpcRemoteError
            ? err.rawMessage
            : err instanceof Error
              ? err.message
              : String(err);
        const data = err instanceof JsonRpcRemoteError ? err.data : undefined;
        this.writeJson({
          jsonrpc: "2.0",
          id: req.id,
          error: { code, message, ...(data !== undefined ? { data } : {}) },
        });
      }
    } finally {
      this.activeInbound.delete(req.id);
    }
  }

  request<TRes = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<TRes> {
    if (this.closed) {
      return Promise.reject(new AapError("internal", `${this.label} connection is closed`, { retryable: true }));
    }
    if (signal?.aborted) {
      return Promise.reject(new AapError("cancelled", `${this.label} request ${method} aborted`));
    }

    const id = this.nextId++;
    return new Promise<TRes>((resolve, reject) => {
      const onAbort = () => {
        if (this.pendingOutbound.delete(id)) {
          try {
            this.notify("$/cancel_request", { id });
          } catch {
            // ignore write error during cancel
          }
          reject(new AapError("cancelled", `${this.label} request ${method} cancelled`));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingOutbound.set(id, {
        resolve: (val) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(val as TRes);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      try {
        this.writeJson({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        this.pendingOutbound.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.writeJson({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async close(): Promise<void> {
    if (this.closed && (!this.childProcess || this.childProcess.exitCode !== null)) {
      return;
    }
    this.closed = true;
    this.rl.close();
    if (this.childProcess && this.childProcess.exitCode === null) {
      killChildProcessTree(this.childProcess, { signal: "SIGTERM" });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (this.childProcess) killChildProcessTree(this.childProcess, { signal: "SIGKILL" });
          resolve();
        }, 1500);
        timer.unref();
        this.childProcess!.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

// ── Shared ACP/AGY Mapper Primitives ─────────────────────────────────────────────────────────────────────────

function normalizePatchHeaderPath(raw: string, stripGitPrefix: boolean): string | undefined {
  let cleaned = raw.trim();
  if (!cleaned || cleaned === "/dev/null") return undefined;
  const tabIdx = cleaned.indexOf("\t");
  if (tabIdx !== -1) cleaned = cleaned.slice(0, tabIdx).trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  if (stripGitPrefix && (cleaned.startsWith("a/") || cleaned.startsWith("b/"))) {
    cleaned = cleaned.slice(2);
  }
  return cleaned.length > 0 && cleaned !== "/dev/null" ? cleaned : undefined;
}

/** Parses unified git/diff patches into AAP `ToolItem["diffs"]` entries. */
export function parseUnifiedGitPatchToDiffs(
  patchText: string,
  changes?: ReadonlyArray<{ operation?: string; path?: string; oldPath?: string }>,
): NonNullable<ToolItem["diffs"]> {
  const out: NonNullable<ToolItem["diffs"]> = [];
  const normalized = patchText.replace(/\r\n/g, "\n");
  const sections = normalized.includes("diff --git ")
    ? normalized.split(/(?=^diff --git )/m).filter((s) => s.trim().length > 0)
    : [normalized];

  for (let idx = 0; idx < sections.length; idx++) {
    const section = sections[idx]!;
    const lines = section.split("\n");
    let minusPathRaw: string | undefined;
    let plusPathRaw: string | undefined;
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let inHunk = false;
    let sawHunk = false;

    for (const line of lines) {
      if (line.startsWith("--- ")) {
        minusPathRaw = line.slice(4);
        continue;
      }
      if (line.startsWith("+++ ")) {
        plusPathRaw = line.slice(4);
        continue;
      }
      if (line.startsWith("@@ ")) {
        if (sawHunk) {
          oldLines.push("...");
          newLines.push("...");
        }
        inHunk = true;
        sawHunk = true;
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith("\\ No newline at end of file")) continue;
      if (line.startsWith(" ")) {
        const content = line.slice(1);
        oldLines.push(content);
        newLines.push(content);
      } else if (line.startsWith("-")) {
        oldLines.push(line.slice(1));
      } else if (line.startsWith("+")) {
        newLines.push(line.slice(1));
      }
    }

    const usesABPrefix = Boolean(
      minusPathRaw?.trim().startsWith("a/") && plusPathRaw?.trim().startsWith("b/"),
    );
    const plusPath = plusPathRaw ? normalizePatchHeaderPath(plusPathRaw, usesABPrefix) : undefined;
    const minusPath = minusPathRaw ? normalizePatchHeaderPath(minusPathRaw, usesABPrefix) : undefined;
    const changePath = changes?.[idx]?.path ?? (sections.length === 1 ? changes?.[0]?.path : undefined);
    const filePath = changePath || plusPath || minusPath;
    if (!filePath) continue;

    if (sawHunk) {
      const oldText = oldLines.join("\n");
      const newText = newLines.join("\n");
      out.push({
        path: filePath,
        ...(oldText.length > 0 ? { old_text: oldText } : {}),
        new_text: newText,
      });
    } else {
      out.push({ path: filePath, new_text: section.trim() });
    }
  }

  return out;
}

export interface ElicitationTitledOption {
  const: string;
  title?: string;
  description?: string;
}

export interface ElicitationSchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  enum?: string[];
  enumNames?: string[];
  oneOf?: ElicitationTitledOption[];
  anyOf?: ElicitationTitledOption[];
  default?: unknown;
  items?: {
    type?: string;
    enum?: string[];
    enumNames?: string[];
    oneOf?: ElicitationTitledOption[];
    anyOf?: ElicitationTitledOption[];
  };
}

export interface ElicitationRequestedSchema {
  type?: string;
  properties?: Record<string, ElicitationSchemaProperty>;
  required?: string[];
}

function extractElicitationOptions(
  source:
    | Pick<ElicitationSchemaProperty, "enum" | "enumNames" | "oneOf" | "anyOf">
    | undefined,
): Array<{ value: string; label: string; description?: string }> {
  if (!source) return [];
  const titled = Array.isArray(source.oneOf)
    ? source.oneOf
    : Array.isArray(source.anyOf)
      ? source.anyOf
      : null;
  if (titled && titled.length > 0) {
    const out: Array<{ value: string; label: string; description?: string }> = [];
    for (const entry of titled) {
      if (!entry || typeof entry.const !== "string") continue;
      out.push({
        value: entry.const,
        label: typeof entry.title === "string" && entry.title.trim() ? entry.title : entry.const,
        ...(typeof entry.description === "string" && entry.description.trim()
          ? { description: entry.description }
          : {}),
      });
    }
    if (out.length > 0) return out;
  }
  if (Array.isArray(source.enum) && source.enum.length > 0) {
    return source.enum.map((val, i) => ({
      value: val,
      label: source.enumNames?.[i] ?? val,
    }));
  }
  return [];
}

function isCompanionOtherProperty(
  prop: ElicitationSchemaProperty | undefined,
  required: boolean,
): boolean {
  if (!prop || required) return false;
  if (prop.type !== undefined && prop.type !== "string") return false;
  return extractElicitationOptions(prop).length === 0;
}

/**
 * Maps JSON Schema elicitation fields (including MCP/ACP titled `oneOf` / `items.anyOf` enums
 * and paired optional `${key}_other` custom-answer fields) into AAP `FormField[]`.
 */
export function mapElicitationFields(schema: ElicitationRequestedSchema | undefined): FormField[] {
  const fields: FormField[] = [];
  const props = schema?.properties ?? {};
  const requiredSet = new Set(schema?.required ?? []);
  const foldedOtherKeys = new Set<string>();

  // Identify optional `${key}_other` string fields paired with select fields so they fold into `allow_custom: true`.
  for (const [key, prop] of Object.entries(props)) {
    const isMulti = prop.type === "array" && extractElicitationOptions(prop.items).length > 0;
    const isSingle = prop.type !== "array" && extractElicitationOptions(prop).length > 0;
    if (!isMulti && !isSingle) continue;
    const otherKey = `${key}_other`;
    if (otherKey in props && isCompanionOtherProperty(props[otherKey], requiredSet.has(otherKey))) {
      foldedOtherKeys.add(otherKey);
    }
  }

  for (const [key, prop] of Object.entries(props)) {
    if (foldedOtherKeys.has(key)) continue;
    const hasOther = foldedOtherKeys.has(`${key}_other`);
    const multiOptions = prop.type === "array" ? extractElicitationOptions(prop.items) : [];
    const singleOptions = prop.type !== "array" ? extractElicitationOptions(prop) : [];

    if (multiOptions.length > 0) {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "multi_select",
          options: multiOptions,
          ...(hasOther ? { allow_custom: true } : {}),
        },
      });
    } else if (singleOptions.length > 0) {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "single_select",
          options: singleOptions,
          ...(hasOther ? { allow_custom: true } : {}),
        },
      });
    } else if (prop.type === "boolean") {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "single_select",
          options: [
            { value: "true", label: "Yes" },
            { value: "false", label: "No" },
          ],
        },
      });
    } else {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "text",
          ...(typeof prop.default === "string"
            ? { default_value: prop.default }
            : typeof prop.default === "number"
              ? { default_value: String(prop.default) }
              : {}),
        },
      });
    }
  }
  return fields;
}

/**
 * Converts AAP `sessions.interact` form `input` back to ACP/MCP `elicitation/create` `content`:
 * - Splits custom "Other" values from folded `${key}_other` select fields back into `content[otherKey]`.
 * - Coerces string `"true"`/`"false"` back to booleans for `type: "boolean"` schema properties.
 */
export function mapElicitationInputToContent(
  schema: ElicitationRequestedSchema | undefined,
  rawInput: unknown,
): Record<string, unknown> {
  if (!isRecord(rawInput)) return {};
  const props = schema?.properties;
  if (!props) return { ...rawInput };

  const requiredSet = new Set(schema?.required ?? []);
  const content: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(rawInput)) {
    const prop = props[key];
    if (!prop) {
      content[key] = val;
      continue;
    }

    const otherKey = `${key}_other`;
    const hasFoldedOther =
      otherKey in props && isCompanionOtherProperty(props[otherKey], requiredSet.has(otherKey));

    if (prop.type === "array") {
      const options = extractElicitationOptions(prop.items);
      if (hasFoldedOther && options.length > 0 && Array.isArray(val)) {
        const known = new Set(options.map((o) => o.value));
        const selected: string[] = [];
        const custom: string[] = [];
        for (const item of val) {
          if (typeof item !== "string") continue;
          if (known.has(item)) selected.push(item);
          else if (item.trim()) custom.push(item.trim());
        }
        if (selected.length > 0) content[key] = selected;
        if (custom.length > 0) content[otherKey] = custom.join(", ");
        continue;
      }
      content[key] = val;
      continue;
    }

    const singleOptions = extractElicitationOptions(prop);
    if (hasFoldedOther && singleOptions.length > 0 && typeof val === "string") {
      const known = new Set(singleOptions.map((o) => o.value));
      if (known.has(val)) {
        content[key] = val;
      } else if (val.trim()) {
        content[otherKey] = val.trim();
      }
      continue;
    }

    if (prop.type === "boolean") {
      if (val === "true") content[key] = true;
      else if (val === "false") content[key] = false;
      else content[key] = val;
      continue;
    }

    content[key] = val;
  }

  return content;
}

/** Unified JSON-RPC error → AAP error mapping shared by ACP and Antigravity adapters. */
export function mapAcpLikeErrorToAapError(err: unknown): AapError {
  if (err instanceof AapError) return err;
  if (err instanceof JsonRpcRemoteError) {
    const details = isRecord(err.data) ? err.data : undefined;
    if (err.code === -32000) {
      return new AapError("unauthenticated", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (err.code === -32002) {
      return new AapError("not_found", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (err.code === -32800) {
      return new AapError("cancelled", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (err.code === -32601) {
      return new AapError("unsupported_capability", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (err.code === -32602) {
      return new AapError("invalid_argument", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (details?.reason === "thread_active_writer") {
      return new AapError("busy", err.message, {
        retryable: true,
        details,
        cause: err,
      });
    }
    return new AapError("internal", err.message, {
      retryable: true,
      ...(details ? { details } : {}),
      cause: err,
    });
  }
  return AapError.fromUnknown(err);
}

/** Unified ACP/JSON-RPC error → AAP `DomainError` classification. */
export function classifyAcpLikeDomainError(err: unknown): DomainError {
  if (err instanceof AapError) {
    if (err.code === "cancelled") return { code: "cancelled", message: err.message, retryable: true };
    if (err.code === "unauthenticated") return { code: "auth_required", message: err.message, retryable: false };
    if (err.code === "not_found") return { code: "not_found", message: err.message, retryable: false };
    return { code: err.code, message: err.message, retryable: err.retryable };
  }
  if (err instanceof JsonRpcRemoteError) {
    if (err.code === -32000) return { code: "auth_required", message: err.message, retryable: false };
    if (err.code === -32002) return { code: "not_found", message: err.message, retryable: false };
    if (err.code === -32800) return { code: "cancelled", message: err.message, retryable: true };
    const lower = err.message.toLowerCase();
    if (lower.includes("rate limit") || lower.includes("429") || lower.includes("quota")) {
      return { code: "rate_limited", message: err.message, retryable: true };
    }
    if (lower.includes("context") && (lower.includes("limit") || lower.includes("overflow") || lower.includes("too long"))) {
      return { code: "context_overflow", message: err.message, retryable: false };
    }
    return { code: "provider_error", message: err.message, retryable: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { code: "provider_error", message, retryable: true };
}
