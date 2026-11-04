import { createHash } from "node:crypto";

/** Deterministic opaque id: `<prefix>_<first 20 hex of sha256(parts joined by NUL)>`. */
export function opaqueId(prefix: string, ...parts: Array<string | number>): string {
  const h = createHash("sha256");
  for (const p of parts) {
    h.update(String(p));
    h.update("\0");
  }
  return `${prefix}_${h.digest("hex").slice(0, 20)}`;
}

/** Canonical JSON: object keys sorted recursively, so key order never changes identity. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = sortKeys(v);
    }
    return out;
  }
  return value;
}
