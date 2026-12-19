import { open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

function version(data: string): string | undefined {
  const value = JSON.parse(data).version;
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value) ? value : undefined;
}

/** Read the installed Electron package version without executing any of its code.
 * An absent IDE version lets the server start but causes model requests to fail. */
export async function installedVersion(executable: string): Promise<string | undefined> {
  const resources = dirname(dirname(executable));
  try {
    const unpacked = version(await readFile(join(resources, "app", "package.json"), "utf8"));
    if (unpacked) return unpacked;
  } catch { /* packaged application */ }
  const file = await open(join(resources, "app.asar"), "r").catch(() => undefined);
  if (!file) return;
  try {
    // ASAR contains two length-prefixed Pickles followed by file contents.
    const header = Buffer.alloc(16);
    if ((await file.read(header, 0, 16, 0)).bytesRead !== 16) return;
    const base = 8 + header.readUInt32LE(4);
    const length = header.readUInt32LE(12);
    if (!length || length > 16 << 20 || base < length + 16) return;
    const index = Buffer.alloc(length);
    if ((await file.read(index, 0, length, 16)).bytesRead !== length) return;
    const entry = JSON.parse(index.toString()).files?.["package.json"];
    const offset = Number(entry?.offset);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(entry?.size) ||
        entry.size <= 0 || entry.size > 1 << 20) return;
    const body = Buffer.alloc(entry.size);
    if ((await file.read(body, 0, body.length, base + offset)).bytesRead !== body.length) return;
    return version(body.toString());
  } catch { return; } finally { await file.close(); }
}
