import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Payload } from "./connect.js";

// AAP transports host paths only. Never trust a filename supplied by a model.
export class MediaCache {
  private directory?: string;
  private paths = new Map<string, string>();
  store(entry: Payload) {
    const data = entry.base64Data ?? entry.inlineData;
    if (typeof data !== "string" || !data || data.length > (64 << 20)) return;
    const digest = createHash("sha256").update(data).digest("hex");
    let uri = this.paths.get(digest);
    if (!uri) {
      const extension = /^\w+\/(png|jpe?g|webp|gif|mp4|wav|pdf)$/i.exec(entry.mimeType)?.[1] ?? "bin";
      this.directory ??= mkdtempSync(join(tmpdir(), "aap-agy-"));
      const file = join(this.directory, digest + "." + extension);
      writeFileSync(file, Buffer.from(data, "base64"), { mode: 0o600, flag: "wx" });
      uri = pathToFileURL(file).href;
      this.paths.set(digest, uri);
    }
    return uri;
  }
  close() {
    this.paths.clear();
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}
