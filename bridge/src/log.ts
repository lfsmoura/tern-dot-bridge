import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

// Metadata-only health log: event categories and counts, never message
// bodies, labels, paths, URLs, tokens or secrets. Values are restricted to
// short identifiers and numbers so a careless caller cannot log free text.

type Value = string | number | boolean | null;
const SAFE = /^[A-Za-z0-9_.:-]{0,64}$/;

export class MetaLog {
  readonly #path: string | null;
  readonly #max: number;
  readonly #keep: number;

  constructor(path: string | null, maxBytes: number, keep: number) {
    this.#path = path;
    this.#max = maxBytes;
    this.#keep = keep;
    if (path) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  write(event: string, fields: Record<string, Value> = {}) {
    const clean: Record<string, Value> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (!SAFE.test(k)) continue;
      clean[k] = typeof v === "string" && !SAFE.test(v) ? "[omitted]" : v;
    }
    const line = `${JSON.stringify({ at: new Date().toISOString(), event: SAFE.test(event) ? event : "invalid_event", ...clean })}\n`;
    if (!this.#path) return;
    this.#rotate(Buffer.byteLength(line));
    const fresh = !existsSync(this.#path);
    appendFileSync(this.#path, line);
    if (fresh) chmodSync(this.#path, 0o600);
  }

  #rotate(incoming: number) {
    const p = this.#path!;
    if (!existsSync(p) || statSync(p).size + incoming <= this.#max) return;
    rmSync(`${p}.${this.#keep}`, { force: true });
    for (let i = this.#keep - 1; i >= 1; i -= 1) if (existsSync(`${p}.${i}`)) renameSync(`${p}.${i}`, `${p}.${i + 1}`);
    renameSync(p, `${p}.1`);
  }
}
