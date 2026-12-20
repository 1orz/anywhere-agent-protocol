import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import {
  JsonRpcRemoteError,
  StdioJsonRpcConnection,
  SESSION_TITLE_MAX_LENGTH,
  classifyAcpLikeDomainError,
  clipSessionTitle,
  ensureWindowsHidePreloadScript,
  formatSlashCommandLine,
  inspectWindowsPeExecutable,
  isWindowsPosixShim,
  killChildProcessTree,
  mapAcpLikeErrorToAapError,
  mapElicitationFields,
  mapElicitationInputToContent,
  normalizeCommandName,
  resolveSessionTitle,
  resolveWindowsCmdShimToExe,
  resolveWindowsCmdShimToJs,
  resolveWindowsNativeExeFromJsLauncher,
  resolveWindowsSpawnCommand,
  sanitizeChildEnv,
} from "../src/adapters.js";

describe("@anywhere-labs/aap/adapters shared primitives", () => {
  it("sanitizeChildEnv strips ELECTRON_RUN_AS_NODE from base and overlay", () => {
    const clean = sanitizeChildEnv(
      { PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" },
      { EXTRA: "ok", ELECTRON_RUN_AS_NODE: "1" },
    );
    assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(clean.PATH, "/usr/bin");
    assert.equal(clean.EXTRA, "ok");
  });

  it("normalizeCommandName and formatSlashCommandLine strip duplicate leading slashes", () => {
    assert.equal(normalizeCommandName("///review "), "review");
    assert.equal(formatSlashCommandLine({ id: "review", name: "/review", args: "  HEAD~1  " }), "/review HEAD~1");
    assert.equal(formatSlashCommandLine({ id: "compact", name: "compact" }), "/compact");
  });

  it("StdioJsonRpcConnection handles spawn ENOENT without uncaught error and isolates async notification rejections", async () => {
    const missing = StdioJsonRpcConnection.spawn("definitely-missing-aap-binary-xyz-999", [], {
      label: "TestACP",
    });
    const closedReason = await new Promise<string | undefined>((resolve) => {
      missing.onClose((reason) => resolve(reason));
    });
    assert.ok(missing.isClosed);
    assert.match(closedReason ?? "", /Failed to spawn TestACP|ENOENT/i);
    await assert.rejects(() => missing.request("initialize", {}));

    const input = new PassThrough();
    const output = new PassThrough();
    const conn = new StdioJsonRpcConnection(input, output, undefined, { label: "TestACP" });
    let seen = false;
    conn.onNotification(async () => {
      seen = true;
      throw new Error("boom inside async notification");
    });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {} })}\n`);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(seen, true);
    assert.equal(conn.isClosed, false);
    await conn.close();
  });

  it("mapElicitationFields maps multi_select, single_select, boolean, and text defaults", () => {
    const fields = mapElicitationFields({
      properties: {
        tags: { type: "array", title: "Tags", items: { type: "string", enum: ["a", "b"], enumNames: ["Alpha", "Beta"] } },
        env: { type: "string", enum: ["dev", "prod"] },
        confirm: { type: "boolean", title: "Proceed?" },
        note: { type: "string", default: "hello" },
      },
      required: ["tags", "confirm"],
    });
    assert.equal(fields.find((f) => f.id === "tags")?.input.type, "multi_select");
    assert.equal(fields.find((f) => f.id === "env")?.input.type, "single_select");
    assert.equal(fields.find((f) => f.id === "confirm")?.input.type, "single_select");
    assert.equal(fields.find((f) => f.id === "note")?.input.type, "text");
    assert.equal((fields.find((f) => f.id === "note")?.input as { default_value?: string }).default_value, "hello");
  });

  it("mapElicitationFields & mapElicitationInputToContent support titled oneOf/anyOf enums and paired _other fields", () => {
    const schema = {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "Q1: Choose one option",
          oneOf: [
            { const: "1", title: "Alpha" },
            { const: "2", title: "Beta" },
          ],
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Q1: Choose one option",
        },
        q2: {
          type: "array",
          title: "Q2: Choose options",
          items: {
            anyOf: [
              { const: "1", title: "Red" },
              { const: "2", title: "Blue" },
            ],
          },
        },
        q2_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Q2: Choose options",
        },
        ok: { type: "boolean", title: "Confirm?" },
      },
    };

    const fields = mapElicitationFields(schema);
    // Paired *_other properties fold into allow_custom on q1 & q2 instead of extra wizard steps.
    assert.deepEqual(fields.map((f) => f.id), ["q1", "q2", "ok"]);
    assert.deepEqual(fields[0]?.input, {
      type: "single_select",
      options: [
        { value: "1", label: "Alpha" },
        { value: "2", label: "Beta" },
      ],
      allow_custom: true,
    });
    assert.deepEqual(fields[1]?.input, {
      type: "multi_select",
      options: [
        { value: "1", label: "Red" },
        { value: "2", label: "Blue" },
      ],
      allow_custom: true,
    });

    // Standard enum selection + mixed multi-select with custom "Other" text + boolean coercion.
    assert.deepEqual(
      mapElicitationInputToContent(schema, {
        q1: "2",
        q2: ["1", "Purple"],
        ok: "true",
      }),
      {
        q1: "2",
        q2: ["1"],
        q2_other: "Purple",
        ok: true,
      },
    );

    // Custom single-select text routes strictly to q1_other (without invalid enum q1).
    assert.deepEqual(
      mapElicitationInputToContent(schema, {
        q1: "Something custom",
        q2: ["Only custom"],
        ok: "false",
      }),
      {
        q1_other: "Something custom",
        q2_other: "Only custom",
        ok: false,
      },
    );
  });

  it("mapAcpLikeErrorToAapError and classifyAcpLikeDomainError cover -32601, thread_active_writer, and quota", () => {
    const unsup = mapAcpLikeErrorToAapError(new JsonRpcRemoteError({ code: -32601, message: "Method not found" }));
    assert.equal(unsup.code, "unsupported_capability");

    const busy = mapAcpLikeErrorToAapError(
      new JsonRpcRemoteError({ code: -32001, message: "Locked", data: { reason: "thread_active_writer" } }),
    );
    assert.equal(busy.code, "busy");

    const quota = classifyAcpLikeDomainError(new JsonRpcRemoteError({ code: -32000 + 1, message: "Quota exceeded" }));
    assert.equal(quota.code, "rate_limited");
  });

  it("resolves Windows npm .cmd shims to node + cli.js and skips extensionless POSIX #! shims", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aap-win-shim-"));
    try {
      const cliJs = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
      mkdirSync(path.dirname(cliJs), { recursive: true });
      writeFileSync(cliJs, "// codex entrypoint\n");
      const posixShim = path.join(dir, "codex");
      writeFileSync(posixShim, "#!/bin/sh\nexec node cli.js \"$@\"\n");
      const cmdShim = path.join(dir, "codex.cmd");
      writeFileSync(
        cmdShim,
        '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      );
      const plainBat = path.join(dir, "custom.cmd");
      writeFileSync(plainBat, "@echo off\r\necho hello\r\n");

      assert.equal(isWindowsPosixShim(posixShim), true);
      assert.equal(isWindowsPosixShim(cmdShim), false);
      assert.equal(resolveWindowsCmdShimToJs(cmdShim), cliJs);
      assert.equal(resolveWindowsCmdShimToJs(plainBat), undefined);

      // Direct .cmd shim resolves to node + cli.js with zero cmd.exe involvement.
      const fromCmd = resolveWindowsSpawnCommand(cmdShim, ["app-server"], {
        platform: "win32",
        nodeExecPath: "C:\\nvm4w\\nodejs\\node.exe",
      });
      assert.deepEqual(fromCmd, {
        command: "C:\\nvm4w\\nodejs\\node.exe",
        args: [cliJs, "app-server"],
      });

      // Extensionless POSIX shim on Windows resolves sibling .cmd -> cli.js instead of spawning #!/bin/sh.
      const fromPosix = resolveWindowsSpawnCommand(posixShim, ["app-server"], {
        platform: "win32",
        env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        nodeExecPath: "C:\\nvm4w\\nodejs\\node.exe",
      });
      assert.deepEqual(fromPosix, {
        command: "C:\\nvm4w\\nodejs\\node.exe",
        args: [cliJs, "app-server"],
      });

      // Bare command on PATH picks .cmd (skipping extensionless POSIX shim) and resolves to node + cli.js.
      const fromBare = resolveWindowsSpawnCommand("codex", ["app-server"], {
        platform: "win32",
        env: { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        nodeExecPath: "C:\\nvm4w\\nodejs\\node.exe",
      });
      assert.deepEqual(fromBare, {
        command: "C:\\nvm4w\\nodejs\\node.exe",
        args: [cliJs, "app-server"],
      });

      // Non-JS .cmd falls back to cmd.exe /d /s /c with windowsVerbatimArguments.
      const fromPlain = resolveWindowsSpawnCommand(plainBat, ["--flag", "a b"], {
        platform: "win32",
        env: { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
      });
      assert.equal(fromPlain.command, "C:\\Windows\\System32\\cmd.exe");
      assert.equal(fromPlain.windowsVerbatimArguments, true);
      assert.equal(fromPlain.args[0], "/d");
      assert.equal(fromPlain.args[1], "/s");
      assert.equal(fromPlain.args[2], "/c");

      // Node.js built-in `npx.cmd` uses `%~dp0` (with NO trailing `%`) -> resolves to node + npx-cli.js!
      const npxCliJs = path.join(dir, "node_modules", "npm", "bin", "npx-cli.js");
      mkdirSync(path.dirname(npxCliJs), { recursive: true });
      writeFileSync(npxCliJs, "// npx cli\n");
      writeFileSync(
        path.join(dir, "npx.cmd"),
        '@ECHO OFF\r\nSET "NPM_PREFIX_NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"\r\n"%NODE_EXE%" "%NPM_PREFIX_NPX_CLI_JS%" %*\r\n',
      );
      const fromNpx = resolveWindowsSpawnCommand("npx", ["-y", "@openma/pi-acp"], {
        platform: "win32",
        env: { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        nodeExecPath: "C:\\nvm4w\\nodejs\\node.exe",
      });
      assert.deepEqual(fromNpx, {
        command: "C:\\nvm4w\\nodejs\\node.exe",
        args: [npxCliJs, "-y", "@openma/pi-acp"],
      });

      // Stopping a Windows cmd.exe-wrapped agent terminates the full process tree via taskkill /T /F.
      const calls: Array<{ command: string; args: readonly string[] }> = [];
      let directKills = 0;
      killChildProcessTree(
        { pid: 4242, killed: false, exitCode: null, kill: () => { directKills += 1; return true; } },
        {
          platform: "win32",
          spawnFn: (command, args) => {
            calls.push({ command, args });
            return { on: () => undefined };
          },
        },
      );
      assert.deepEqual(calls, [{ command: "taskkill", args: ["/PID", "4242", "/T", "/F"] }]);
      assert.equal(directKills, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves pass-through Windows .cmd shims pointing to native .exe binaries directly without cmd.exe", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aap-win-exe-shim-"));
    try {
      const claudeExe = path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
      mkdirSync(path.dirname(claudeExe), { recursive: true });
      writeFileSync(claudeExe, "MZ-dummy");

      // 1. Exact npm cmd-shim template for @anthropic-ai/claude-code@2.1.346 (9 lines).
      const claudeCmd = path.join(dir, "claude.cmd");
      writeFileSync(
        claudeCmd,
        [
          "@ECHO off",
          "GOTO start",
          ":find_dp0",
          "SET dp0=%~dp0",
          "EXIT /b",
          ":start",
          "SETLOCAL",
          "CALL :find_dp0",
          '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
          "",
        ].join("\r\n"),
      );
      const claudePosix = path.join(dir, "claude");
      writeFileSync(claudePosix, '#!/bin/sh\nexec "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe" "$@"\n');

      assert.equal(resolveWindowsCmdShimToJs(claudeCmd), undefined);
      assert.equal(resolveWindowsCmdShimToExe(claudeCmd), claudeExe);
      assert.deepEqual(
        resolveWindowsSpawnCommand(claudeCmd, ["--version"], { platform: "win32" }),
        { command: claudeExe, args: ["--version"] },
      );
      assert.deepEqual(
        resolveWindowsSpawnCommand(claudePosix, ["--version"], {
          platform: "win32",
          env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        }),
        { command: claudeExe, args: ["--version"] },
      );
      assert.deepEqual(
        resolveWindowsSpawnCommand("claude", ["--version"], {
          platform: "win32",
          env: { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        }),
        { command: claudeExe, args: ["--version"] },
      );

      // 2. Modern pnpm/npm cmd-shim using `endLocal & goto #_undefined_# ...`
      const pnpmCmd = path.join(dir, "claude-pnpm.cmd");
      writeFileSync(
        pnpmCmd,
        [
          "@ECHO off",
          "GOTO start",
          ":find_dp0",
          "SET dp0=%~dp0",
          "EXIT /b",
          ":start",
          "SETLOCAL",
          "CALL :find_dp0",
          'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*',
        ].join("\r\n"),
      );
      assert.equal(resolveWindowsCmdShimToExe(pnpmCmd), claudeExe);

      // 3. Direct `%~dp0` wrapper with exit /b %errorlevel% and unquoted variant.
      const scoopCmd = path.join(dir, "claude-scoop.cmd");
      writeFileSync(
        scoopCmd,
        '\uFEFF@echo off\r\n"%~dp0node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\nexit /b %errorlevel%\r\n',
      );
      assert.equal(resolveWindowsCmdShimToExe(scoopCmd), claudeExe);

      const unquotedCmd = path.join(dir, "claude-unquoted.cmd");
      writeFileSync(unquotedCmd, "@%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe %*\r\n");
      assert.equal(resolveWindowsCmdShimToExe(unquotedCmd), claudeExe);

      // 4. Safety guardrails: NEVER unwrap JS shims (even with sibling node.exe), custom env wrappers,
      //    fixed-arg wrappers, redirections, or multi-command scripts.
      writeFileSync(path.join(dir, "node.exe"), "MZ-node");
      const brokenJsShim = path.join(dir, "broken-js.cmd");
      writeFileSync(
        brokenJsShim,
        [
          "@ECHO off",
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ") ELSE (",
          '  SET "_prog=node"',
          ")",
          '"%_prog%" "%dp0%\\node_modules\\missing\\cli.js" %*',
        ].join("\r\n"),
      );
      assert.equal(resolveWindowsCmdShimToExe(brokenJsShim), undefined);

      const envWrapper = path.join(dir, "with-env.cmd");
      writeFileSync(
        envWrapper,
        '@echo off\r\nSET CUSTOM_FLAG=1\r\n"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      );
      assert.equal(resolveWindowsCmdShimToExe(envWrapper), undefined);
      assert.equal(
        resolveWindowsSpawnCommand(envWrapper, ["--version"], {
          platform: "win32",
          env: { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
        }).command,
        "C:\\Windows\\System32\\cmd.exe",
      );

      const extraArgWrapper = path.join(dir, "with-arg.cmd");
      writeFileSync(
        extraArgWrapper,
        '@echo off\r\n"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" --fixed %*\r\n',
      );
      assert.equal(resolveWindowsCmdShimToExe(extraArgWrapper), undefined);

      const redirectWrapper = path.join(dir, "with-redir.cmd");
      writeFileSync(
        redirectWrapper,
        '@echo off\r\n"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %* > out.log\r\n',
      );
      assert.equal(resolveWindowsCmdShimToExe(redirectWrapper), undefined);

      const multiCmdWrapper = path.join(dir, "multi.cmd");
      writeFileSync(
        multiCmdWrapper,
        '@echo off\r\necho starting\r\n"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      );
      assert.equal(resolveWindowsCmdShimToExe(multiCmdWrapper), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inspectWindowsPeExecutable validates healthy PE images and flags truncated or non-PE binaries", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aap-pe-check-"));
    try {
      const buildPe = (declaredBunEnd: number, actualSize: number): Buffer => {
        const buf = Buffer.alloc(actualSize);
        // DOS header: "MZ" + e_lfanew = 0x80
        buf[0] = 0x4d;
        buf[1] = 0x5a;
        const peOff = 0x80;
        buf.writeUInt32LE(peOff, 0x3c);
        // PE signature "PE\0\0"
        buf[peOff] = 0x50;
        buf[peOff + 1] = 0x45;
        buf[peOff + 2] = 0x00;
        buf[peOff + 3] = 0x00;
        // NumberOfSections = 2, SizeOfOptionalHeader = 0xF0 (PE32+)
        buf.writeUInt16LE(2, peOff + 6);
        buf.writeUInt16LE(0xf0, peOff + 20);
        const secOff = peOff + 24 + 0xf0;
        // Section 0: ".text" rawPtr=0x400, rawSize=0x200
        buf.write(".text", secOff, "ascii");
        buf.writeUInt32LE(0x200, secOff + 16);
        buf.writeUInt32LE(0x400, secOff + 20);
        // Section 1: ".bun" rawPtr=0x600, rawSize=(declaredBunEnd - 0x600)
        buf.write(".bun", secOff + 40, "ascii");
        buf.writeUInt32LE(declaredBunEnd - 0x600, secOff + 40 + 16);
        buf.writeUInt32LE(0x600, secOff + 40 + 20);
        return buf;
      };

      const validExe = path.join(dir, "valid.exe");
      writeFileSync(validExe, buildPe(0x1000, 0x1200)); // overlay after last section is valid
      assert.deepEqual(inspectWindowsPeExecutable(validExe), { valid: true });

      const truncatedExe = path.join(dir, "truncated.exe");
      writeFileSync(truncatedExe, buildPe(0x2000, 0x1000)); // truncated mid-.bun section
      const truncRes = inspectWindowsPeExecutable(truncatedExe);
      assert.equal(truncRes.valid, false);
      if (!truncRes.valid) {
        assert.match(truncRes.reason, /truncated PE section \.bun/i);
      }

      const emptyExe = path.join(dir, "empty.exe");
      writeFileSync(emptyExe, "");
      const emptyRes = inspectWindowsPeExecutable(emptyExe);
      assert.equal(emptyRes.valid, false);

      const htmlExe = path.join(dir, "error-page.exe");
      writeFileSync(htmlExe, "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>".repeat(4));
      const htmlRes = inspectWindowsPeExecutable(htmlExe);
      assert.equal(htmlRes.valid, false);
      if (!htmlRes.valid) {
        assert.match(htmlRes.reason, /missing Windows MZ/i);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unwraps chained managed-npm .cmd wrappers and resolves @openai/codex and @github/copilot directly to native .exe", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aap-win-native-launcher-"));
    try {
      // Simulate AA managed-npm layout:
      //   <dir>/bin/codex.cmd -> CALL "<dir>/node_modules/.bin/codex.cmd" %*
      //   <dir>/node_modules/.bin/codex.cmd -> "%dp0%\..\@openai\codex\bin\codex.js" %*
      //   <dir>/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe
      const codexJs = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
      const codexExeX64 = path.join(
        dir,
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe",
      );
      const codexExeArm64 = path.join(
        dir,
        "node_modules",
        "@openai",
        "codex-win32-arm64",
        "vendor",
        "aarch64-pc-windows-msvc",
        "bin",
        "codex.exe",
      );
      const dotBinCodexCmd = path.join(dir, "node_modules", ".bin", "codex.cmd");
      const wrapperCodexCmd = path.join(dir, "bin", "codex.cmd");

      mkdirSync(path.dirname(codexJs), { recursive: true });
      mkdirSync(path.dirname(codexExeX64), { recursive: true });
      mkdirSync(path.dirname(codexExeArm64), { recursive: true });
      mkdirSync(path.dirname(dotBinCodexCmd), { recursive: true });
      mkdirSync(path.dirname(wrapperCodexCmd), { recursive: true });

      writeFileSync(codexJs, "// @openai/codex launcher\n");
      writeFileSync(codexExeX64, "MZ-x64");
      writeFileSync(codexExeArm64, "MZ-arm64");
      writeFileSync(
        dotBinCodexCmd,
        '@ECHO off\r\n"%_prog%" "%dp0%\\..\\@openai\\codex\\bin\\codex.js" %*\r\n',
      );
      writeFileSync(
        wrapperCodexCmd,
        [
          "@ECHO OFF",
          "SETLOCAL",
          `WHERE node.exe >NUL 2>NUL || SET "PATH=%PATH%;${path.join(dir, ".runtime-bin")}"`,
          `CALL "${dotBinCodexCmd}" %*`,
          "EXIT /B %ERRORLEVEL%",
          "",
        ].join("\r\n"),
      );

      // Chained wrapper resolves to codex.js, and native launcher lookup resolves straight to codex.exe!
      assert.equal(resolveWindowsCmdShimToJs(wrapperCodexCmd), codexJs);
      assert.equal(resolveWindowsNativeExeFromJsLauncher(codexJs, { arch: "x64" }), codexExeX64);
      assert.equal(resolveWindowsNativeExeFromJsLauncher(codexJs, { arch: "arm64" }), codexExeArm64);

      assert.deepEqual(
        resolveWindowsSpawnCommand(wrapperCodexCmd, ["app-server"], {
          platform: "win32",
          arch: "x64",
          nodeExecPath: "C:\\nodejs\\node.exe",
        }),
        { command: codexExeX64, args: ["app-server"] },
      );

      // Also verify legacy AA managed-npm wrapper (`SET "PATH=...;%PATH%"`) unwraps cleanly too.
      const legacyWrapperCmd = path.join(dir, "bin", "codex-legacy.cmd");
      writeFileSync(
        legacyWrapperCmd,
        [
          "@ECHO OFF",
          "SETLOCAL",
          `SET "PATH=${path.join(dir, ".runtime-bin")};%PATH%"`,
          `CALL "${dotBinCodexCmd}" %*`,
          "EXIT /B %ERRORLEVEL%",
          "",
        ].join("\r\n"),
      );
      assert.deepEqual(
        resolveWindowsSpawnCommand(legacyWrapperCmd, ["--version"], {
          platform: "win32",
          arch: "x64",
        }),
        { command: codexExeX64, args: ["--version"] },
      );

      // `@github/copilot` (`npm-loader.js`) -> `copilot.exe`
      const copilotLoader = path.join(dir, "node_modules", "@github", "copilot", "npm-loader.js");
      const copilotExe = path.join(dir, "node_modules", "@github", "copilot-win32-x64", "copilot.exe");
      const copilotCmd = path.join(dir, "copilot.cmd");
      mkdirSync(path.dirname(copilotLoader), { recursive: true });
      mkdirSync(path.dirname(copilotExe), { recursive: true });
      writeFileSync(copilotLoader, "// copilot loader\n");
      writeFileSync(copilotExe, "MZ-copilot");
      writeFileSync(
        copilotCmd,
        '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@github\\copilot\\npm-loader.js" %*\r\n',
      );
      assert.deepEqual(
        resolveWindowsSpawnCommand(copilotCmd, ["--acp"], {
          platform: "win32",
          arch: "x64",
          nodeExecPath: "C:\\nodejs\\node.exe",
        }),
        { command: copilotExe, args: ["--acp"] },
      );

      // Chained wrapper around native-exe .cmd shim (e.g. managed-npm claude.cmd -> bin/claude.exe).
      const claudeExe = path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
      const dotBinClaudeCmd = path.join(dir, "node_modules", ".bin", "claude.cmd");
      const wrapperClaudeCmd = path.join(dir, "bin", "claude.cmd");
      mkdirSync(path.dirname(claudeExe), { recursive: true });
      writeFileSync(claudeExe, "MZ-claude");
      writeFileSync(
        dotBinClaudeCmd,
        '@ECHO off\r\n"%dp0%\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
      );
      writeFileSync(
        wrapperClaudeCmd,
        `@ECHO OFF\r\nSETLOCAL\r\nCALL "${dotBinClaudeCmd}" %*\r\nEXIT /B %ERRORLEVEL%\r\n`,
      );
      assert.equal(resolveWindowsCmdShimToExe(wrapperClaudeCmd), claudeExe);
      assert.deepEqual(resolveWindowsSpawnCommand(wrapperClaudeCmd, ["--version"], { platform: "win32" }), {
        command: claudeExe,
        args: ["--version"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("injects windowsHide preload for JS-launched .cmd shims and defaults windowsHide=true across CJS/ESM/promisify", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aap-win-hide-preload-"));
    try {
      const preloadPath = ensureWindowsHidePreloadScript({ dir });
      assert.ok(preloadPath);

      const jsCli = path.join(dir, "node_modules", "@qoder-ai", "qodercli", "bundle", "qoder.cjs");
      mkdirSync(path.dirname(jsCli), { recursive: true });
      writeFileSync(jsCli, "// qoder\n");
      const qoderCmd = path.join(dir, "qoder.cmd");
      writeFileSync(
        qoderCmd,
        '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@qoder-ai\\qodercli\\bundle\\qoder.cjs" %*\r\n',
      );

      const resolved = resolveWindowsSpawnCommand(qoderCmd, ["--acp"], {
        platform: "win32",
        nodeExecPath: "C:\\nodejs\\node.exe",
        windowsHidePreload: preloadPath,
      });
      assert.deepEqual(resolved, {
        command: "C:\\nodejs\\node.exe",
        args: ["-r", preloadPath, jsCli, "--acp"],
      });

      // Execute a real ESM script with `-r <preloadPath>` and inspect patched behavior across spawn/execFile/promisify.
      const probeScript = path.join(dir, "probe.mjs");
      writeFileSync(
        probeScript,
        `
import cp, { spawn, spawnSync, execFile } from "node:child_process";
import util from "node:util";

// Run a harmless command with promisify(execFile) to confirm util.promisify.custom still returns { stdout, stderr }.
const execFileAsync = util.promisify(execFile);
const res = await execFileAsync(process.execPath, ["-e", "process.stdout.write('ok')"]);
const rSync = spawnSync(process.execPath, ["-e", "process.stdout.write('sync')"], { encoding: "utf8" });

console.log(JSON.stringify({
  hasStdout: res.stdout === "ok",
  syncOut: rSync.stdout,
  spawnWrapped: cp.spawn.toString().includes("patcher"),
  esmMatchesCjs: spawn === cp.spawn,
  execFileCustomPreserved: typeof execFile[util.promisify.custom] === "function",
}));
`,
      );
      const output = execFileSync(process.execPath, ["-r", preloadPath, probeScript], {
        encoding: "utf8",
        env: { ...process.env, AA_TEST_FORCE_WINDOWS_HIDE_PRELOAD: "1" },
      });
      const parsed = JSON.parse(output.trim()) as Record<string, unknown>;
      assert.deepEqual(parsed, {
        hasStdout: true,
        syncOut: "sync",
        spawnWrapped: true,
        esmMatchesCjs: true,
        execFileCustomPreserved: true,
      });

      // Verify default windowsHide: true injection, explicit windowsHide: false preservation, and AA_ALLOW_CONSOLE_WINDOW opt-out.
      const optProbe = path.join(dir, "opt-probe.cjs");
      writeFileSync(
        optProbe,
        `
const cp = require("node:child_process");
const seen = [];
cp.spawn = (cmd, args, opts) => { seen.push({ fn: "spawn", args, opts }); return null; };
cp.execFile = (file, a, b, c) => { seen.push({ fn: "execFile", a, b, c }); return null; };
require(${JSON.stringify(preloadPath)});
cp.spawn("foo", ["--bar"]);
cp.spawn("foo", ["--bar"], { stdio: "inherit" });
cp.spawn("foo", ["--bar"], { windowsHide: false });
cp.execFile("foo", () => {});
cp.execFile("foo", ["--v"], () => {});
console.log(JSON.stringify(seen));
`,
      );
      const optOut = execFileSync(process.execPath, [optProbe], {
        encoding: "utf8",
        env: { ...process.env, AA_TEST_FORCE_WINDOWS_HIDE_PRELOAD: "1" },
      });
      const seenCalls = JSON.parse(optOut.trim()) as Array<Record<string, unknown>>;
      assert.deepEqual(seenCalls[0]?.opts, { windowsHide: true });
      assert.deepEqual(seenCalls[1]?.opts, { stdio: "inherit", windowsHide: true });
      assert.deepEqual(seenCalls[2]?.opts, { windowsHide: false });
      assert.deepEqual(seenCalls[3]?.a, { windowsHide: true });
      assert.deepEqual(seenCalls[4]?.b, { windowsHide: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves official Windows npm.cmd / npx.cmd to npm-cli.js / npx-cli.js (never npm-prefix.js) and supports corepack shims", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aap-win-npm-real-"));
    try {
      const npmBinDir = path.join(dir, "node_modules", "npm", "bin");
      mkdirSync(npmBinDir, { recursive: true });
      const npmPrefixJs = path.join(npmBinDir, "npm-prefix.js");
      const npmCliJs = path.join(npmBinDir, "npm-cli.js");
      const npxCliJs = path.join(npmBinDir, "npx-cli.js");
      writeFileSync(npmPrefixJs, "console.log('C:\\\\Users\\\\Admin\\\\AppData\\\\Roaming\\\\npm');\n");
      writeFileSync(npmCliJs, "// npm-cli\n");
      writeFileSync(npxCliJs, "// npx-cli\n");

      // Verbatim official Node.js npm.cmd template where NPM_PREFIX_JS appears BEFORE NPM_CLI_JS.
      const npmCmd = path.join(dir, "npm.cmd");
      writeFileSync(
        npmCmd,
        [
          ":: Created by npm, please don't edit manually.",
          "@ECHO OFF",
          "",
          "SETLOCAL",
          "",
          'SET "NODE_EXE=%~dp0\\node.exe"',
          'IF NOT EXIST "%NODE_EXE%" (',
          '  SET "NODE_EXE=node"',
          ")",
          "",
          'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
          'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
          'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
          '  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"',
          ")",
          'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (',
          '  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"',
          ")",
          "",
          '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
          "",
        ].join("\r\n"),
      );

      // Verbatim official Node.js npx.cmd template where NPM_PREFIX_JS appears BEFORE NPX_CLI_JS.
      const npxCmd = path.join(dir, "npx.cmd");
      writeFileSync(
        npxCmd,
        [
          ":: Created by npm, please don't edit manually.",
          "@ECHO OFF",
          "",
          "SETLOCAL",
          "",
          'SET "NODE_EXE=%~dp0\\node.exe"',
          'IF NOT EXIST "%NODE_EXE%" (',
          '  SET "NODE_EXE=node"',
          ")",
          "",
          'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
          'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"',
          'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
          '  SET "NPM_PREFIX_NPX_CLI_JS=%%F\\node_modules\\npm\\bin\\npx-cli.js"',
          ")",
          'IF EXIST "%NPM_PREFIX_NPX_CLI_JS%" (',
          '  SET "NPX_CLI_JS=%NPM_PREFIX_NPX_CLI_JS%"',
          ")",
          "",
          '"%NODE_EXE%" "%NPX_CLI_JS%" %*',
          "",
        ].join("\r\n"),
      );

      // Corepack shim template
      const corepackDist = path.join(dir, "dist", "yarn.js");
      mkdirSync(path.dirname(corepackDist), { recursive: true });
      writeFileSync(corepackDist, "// corepack yarn\n");
      const shimsDir = path.join(dir, "shims");
      mkdirSync(shimsDir, { recursive: true });
      const yarnCmd = path.join(shimsDir, "yarn.cmd");
      writeFileSync(
        yarnCmd,
        [
          "@echo off",
          'IF EXIST "%~dp0\\node.exe" (',
          '  "%~dp0\\node.exe"  "%~dp0\\..\\dist\\yarn.js" %*',
          ") ELSE (",
          '  node  "%~dp0\\..\\dist\\yarn.js" %*',
          ")",
          "",
        ].join("\r\n"),
      );

      assert.equal(resolveWindowsCmdShimToJs(npmCmd), npmCliJs);
      assert.equal(resolveWindowsCmdShimToJs(npxCmd), npxCliJs);
      assert.equal(resolveWindowsCmdShimToJs(yarnCmd), corepackDist);

      const resolvedNpm = resolveWindowsSpawnCommand(npmCmd, ["install", "@openai/codex"], {
        platform: "win32",
        nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
        windowsHidePreload: false,
      });
      assert.deepEqual(resolvedNpm, {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: [npmCliJs, "install", "@openai/codex"],
      });

      const resolvedNpx = resolveWindowsSpawnCommand("npx", ["-y", "amp-acp"], {
        platform: "win32",
        env: { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
        windowsHidePreload: false,
      });
      assert.deepEqual(resolvedNpx, {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: [npxCliJs, "-y", "amp-acp"],
      });

      // JSON-RPC -32602 maps cleanly to AAP invalid_argument (not internal 500)
      const mapped = mapAcpLikeErrorToAapError(
        new JsonRpcRemoteError({ code: -32602, message: "Invalid params: bad value" }),
      );
      assert.equal(mapped.code, "invalid_argument");
      assert.equal(mapped.retryable, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("@anywhere-labs/aap/adapters session titles", () => {
  it("clipSessionTitle collapses whitespace and clips long text with an ellipsis", () => {
    assert.equal(clipSessionTitle("  fix\n the   login\tbug "), "fix the login bug");
    const long = "x".repeat(SESSION_TITLE_MAX_LENGTH + 20);
    const clipped = clipSessionTitle(long);
    assert.equal(clipped.length, SESSION_TITLE_MAX_LENGTH);
    assert.ok(clipped.endsWith("…"));
    assert.equal(clipSessionTitle("abcdef", 4), "abc…");
  });

  it("resolveSessionTitle prefers an explicit title, which may change and is never clipped", () => {
    const explicit = `Named ${"y".repeat(SESSION_TITLE_MAX_LENGTH)}`;
    assert.deepEqual(
      resolveSessionTitle({ explicit, current: "First prompt", derived: ["First prompt"], fallback: "Untitled" }),
      { title: explicit, source: "explicit" },
    );
    assert.deepEqual(
      resolveSessionTitle({ explicit: " Renamed\n again ", current: "Named", fallback: "Untitled" }),
      { title: "Renamed again", source: "explicit" },
    );
  });

  it("resolveSessionTitle keeps a title already shown instead of following newer conversation text", () => {
    assert.deepEqual(
      resolveSessionTitle({ current: "Fix the login bug", derived: ["thanks"], fallback: "Untitled" }),
      { title: "Fix the login bug", source: "current" },
    );
  });

  it("resolveSessionTitle replaces placeholders and the fallback with the first usable derived text", () => {
    for (const current of ["New conversation", "Untitled", "", null, undefined]) {
      assert.deepEqual(
        resolveSessionTitle({
          current,
          derived: [undefined, "   ", "Fix the login bug", "thanks"],
          placeholders: ["New conversation"],
          fallback: "Untitled",
        }),
        { title: "Fix the login bug", source: "derived" },
      );
    }
    assert.equal(resolveSessionTitle({ derived: ["z".repeat(200)], fallback: "Untitled", maxLength: 10 }).title, "zzzzzzzzz…");
  });

  it("resolveSessionTitle falls back when nothing else is usable", () => {
    assert.deepEqual(resolveSessionTitle({ explicit: "  ", derived: [null, ""], fallback: "Untitled session" }), {
      title: "Untitled session",
      source: "fallback",
    });
  });
});
