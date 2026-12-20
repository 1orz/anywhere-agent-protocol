import { open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;

function parseSemver(value: unknown): string | undefined {
  return typeof value === "string" && SEMVER_RE.test(value.trim()) ? value.trim() : undefined;
}

function version(data: string): string | undefined {
  return parseSemver(JSON.parse(data).version);
}

function plistVersion(xml: string): string | undefined {
  const match = /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/u.exec(xml);
  return match ? parseSemver(match[1]) : undefined;
}

/** Read the installed Electron package version without executing any of its code.
 * An absent IDE version lets the server start but causes model requests to fail. */
export async function installedVersion(executable: string): Promise<string | undefined> {
  const resources = dirname(dirname(executable));
  // 1. Unpacked Electron app (`Resources/app/package.json`)
  // 2. Electron runtime (`ELECTRON_RUN_AS_NODE=1` / main process) where `fs` exposes `app.asar`
  //    as a virtual directory (`open(".../app.asar", "r")` fails with EISDIR).
  for (const candidate of [join(resources, "app", "package.json"), join(resources, "app.asar", "package.json")]) {
    try {
      const parsed = version(await readFile(candidate, "utf8"));
      if (parsed) return parsed;
    } catch { /* try next layout */ }
  }
  // 3. Plain Node.js (or Electron with `process.noAsar = true`): parse raw ASAR binary header.
  const file = await open(join(resources, "app.asar"), "r").catch(() => undefined);
  if (file) {
    try {
      // ASAR contains two length-prefixed Pickles followed by file contents.
      const header = Buffer.alloc(16);
      if ((await file.read(header, 0, 16, 0)).bytesRead === 16) {
        const base = 8 + header.readUInt32LE(4);
        const length = header.readUInt32LE(12);
        if (length && length <= 16 << 20 && base >= length + 16) {
          const index = Buffer.alloc(length);
          if ((await file.read(index, 0, length, 16)).bytesRead === length) {
            const entry = JSON.parse(index.toString()).files?.["package.json"];
            const offset = Number(entry?.offset);
            if (Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(entry?.size) &&
                entry.size > 0 && entry.size <= 1 << 20) {
              const body = Buffer.alloc(entry.size);
              if ((await file.read(body, 0, body.length, base + offset)).bytesRead === body.length) {
                const parsed = version(body.toString());
                if (parsed) return parsed;
              }
            }
          }
        }
      }
    } catch { /* fall through to Info.plist */ } finally { await file.close(); }
  }
  // 4. macOS app bundle fallback (`Contents/Info.plist`).
  try {
    return plistVersion(await readFile(join(dirname(resources), "Info.plist"), "utf8"));
  } catch {
    return undefined;
  }
}
