#!/usr/bin/env node
import { serveStdio } from "@anywhere-labs/aap";

import { AgyAgentAdapter, type AgyAdapterOptions } from "./adapter.js";

const USAGE = `Usage: aap-adapter-agy [options]

Runs the Antigravity AAP v0.1 adapter over stdio (NDJSON AAP frames).

Options:
  --cwd <dir>              Default working directory for new sessions
  --agy-bin <path>         agy executable (default: agy)
  --gemini-dir <dir>       Gemini data root (default: ~/.gemini)
  --app-data-dir <dir>     Primary data directory and target for new chats
  --agent-id <id>          Agent id advertised to clients (default: antigravity)
  --agent-title <title>    Agent title advertised to clients (default: Antigravity)
  --transport <type>       native (default) or acp
  --server <path>          Path to Antigravity language_server
  --install-plugin         Install or update the local desktop Sidecar
  --init-timeout-ms <n>    Initialization timeout (default: 180000)
  -h, --help               Show this help
`;

function parseArgs(argv: string[]): { options: AgyAdapterOptions; help: boolean } {
  const options: AgyAdapterOptions = {};
  options.native = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      return { options, help: true };
    }
    const takeValue = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };

    switch (arg) {
      case "--transport": {
        const transport = takeValue();
        if (transport !== "native" && transport !== "acp") throw new Error("Expected native or acp");
        options.transport = transport;
        break;
      }
      case "--install-plugin":
        options.native.installPlugin = true;
        break;
      case "--server":
        options.native.serverPath = takeValue();
        break;
      case "--cwd":
        options.defaultCwd = takeValue();
        break;
      case "--agy-bin":
        options.agyCommand = takeValue();
        break;
      case "--gemini-dir":
        options.geminiDir = takeValue();
        break;
      case "--app-data-dir":
        options.primaryAppDataDir = takeValue();
        break;
      case "--agent-id":
        options.agentId = takeValue();
        break;
      case "--agent-title":
        options.agentTitle = takeValue();
        break;
      case "--init-timeout-ms": {
        const raw = takeValue();
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`--init-timeout-ms must be a positive number, got "${raw}"`);
        }
        options.initTimeoutMs = parsed;
        break;
      }
      default: {
        throw new Error(`Unknown option: ${arg}`);
      }
    }
  }

  return { options, help: false };
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`aap-adapter-agy: ${message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }

  const options: AgyAdapterOptions = {
    onStderr: (line) => process.stderr.write(`[agy] ${line}\n`),
    ...parsed.options,
  };

  const adapter = await AgyAgentAdapter.connect(options);
  const server = serveStdio(adapter);

  let shuttingDown = false;
  const shutdown = async (fromSignal: boolean): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } catch (err) {
      process.stderr.write(`aap-adapter-agy: server close failed: ${String(err)}\n`);
    }
    try {
      await adapter.close();
    } catch (err) {
      process.stderr.write(`aap-adapter-agy: adapter close failed: ${String(err)}\n`);
    }
    if (fromSignal) process.exit(0);
  };

  process.on("SIGINT", () => void shutdown(true));
  process.on("SIGTERM", () => void shutdown(true));
  process.stdin.on("end", () => void shutdown(false));
  process.stdin.resume();
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`aap-adapter-agy: failed to start: ${message}\n`);
  process.exit(1);
});
