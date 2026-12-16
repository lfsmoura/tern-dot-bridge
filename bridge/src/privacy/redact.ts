// Defense-in-depth redaction for opted-in previews and user-visible labels.
// Pattern redaction cannot prove arbitrary text safe; metadata-only mode
// exports no free text at all. See docs/threat-model.md.

const R = "[REDACTED]";

// ANSI CSI/OSC/DCS sequences, other ESC sequences, C0 (except \t \n) and C1 controls,
// DEL, bidi embeddings/overrides/isolates, and zero-width characters.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[PX^_][^\u001b]*(?:\u001b\\)?|\u001b[@-Z\\-_]?/g;
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

export function stripControls(text: string): string {
  return text.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(CONTROLS, "");
}

type Rule = { name: string; re: RegExp; replace: string | ((...m: string[]) => string) };

const RULES: Rule[] = [
  { name: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, replace: `${R}:private_key` },
  { name: "url_userinfo", re: /\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, replace: (_m, scheme) => `${scheme}${R}@` },
  { name: "url_query", re: /\b(https?:\/\/[^\s?#"'<>]+)\?[^\s#"'<>]*/gi, replace: (_m, base) => `${base}?${R}` },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: `${R}:jwt` },
  { name: "webhook_secret", re: /\bwhsec_[A-Za-z0-9+/=]{16,}/g, replace: `${R}:whsec` },
  { name: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g, replace: `${R}:github` },
  { name: "openai_key", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, replace: `${R}:api_key` },
  { name: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g, replace: `${R}:api_key` },
  { name: "stripe_key", re: /\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}/g, replace: `${R}:api_key` },
  { name: "slack_token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, replace: `${R}:slack` },
  { name: "aws_access_key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: `${R}:aws` },
  { name: "google_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: `${R}:api_key` },
  { name: "bearer", re: /\b(bearer|token|basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, replace: (_m, w) => `${w} ${R}` },
  {
    name: "assignment",
    re: /\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_.-]*)(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
    replace: (_m, k, sep) => `${k}${sep}${R}`,
  },
  { name: "home_path", re: /(?:\/Users|\/home)\/[^/\s"'`]+/g, replace: "~" },
  { name: "high_entropy", re: /\b(?=[A-Za-z0-9+/_-]{40,})(?=[^\s]*[0-9])(?=[^\s]*[A-Z])(?=[^\s]*[a-z])[A-Za-z0-9+/_=-]{40,}/g, replace: `${R}:high_entropy` },
];

export type RedactionResult = { text: string; redactions: string[]; truncated: boolean };

/** Truncates to `maxChars` code points, never splitting a surrogate pair. */
export function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return { text, truncated: false };
  return { text: `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`, truncated: true };
}

export function redact(input: string, opts: { maxChars: number; usernames?: string[] }): RedactionResult {
  // Bound the regex work before matching anything.
  let text = stripControls(input.length > 16384 ? input.slice(0, 16384) : input);
  const redactions: string[] = [];
  for (const rule of RULES) {
    const before = text;
    text = text.replace(rule.re, rule.replace as never);
    if (text !== before) redactions.push(rule.name);
  }
  for (const user of opts.usernames ?? []) {
    if (user.length < 3) continue;
    const re = new RegExp(`\\b${user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi");
    const before = text;
    text = text.replace(re, "[user]");
    if (text !== before) redactions.push("username");
  }
  const t = truncate(text.trim(), opts.maxChars);
  return { text: t.text, redactions, truncated: t.truncated || input.length > 16384 };
}

/** A user-approved label: printable, single line, bounded. Labels still render as data. */
export function sanitizeLabel(label: string, maxChars = 80): string {
  return truncate(stripControls(label).replace(/\s+/g, " ").trim(), maxChars).text;
}

/** A repo-relative path or basename. Absolute paths and home directories collapse to a basename. */
export function publicRelPath(raw: string, redactText: (s: string) => string): string | null {
  const cleaned = redactText(raw).replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.includes("..")) return null;
  if (cleaned.startsWith("/") || cleaned.startsWith("~")) {
    const base = cleaned.split("/").filter(Boolean).pop() ?? "";
    const name = sanitizeLabel(base, 120);
    return name && name !== "~" ? name : null;
  }
  const rel = sanitizeLabel(cleaned, 180);
  return rel || null;
}

/** First line of a command, redacted and bounded. */
export function publicCommand(raw: string, redactText: (s: string) => string): string | null {
  const line = sanitizeLabel((redactText(raw).split("\n")[0] ?? "").trim(), 80);
  return line || null;
}
