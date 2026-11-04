import type { Evidence, InputKind } from "./types.ts";

// Conservative, explainable input-kind heuristic. It only runs on an opted-in,
// already redacted preview, and only refines *why* a session waits: whether
// it waits at all comes from Tern's structured `waiting_input` state.
// It is wrong sometimes; tests/fixtures/input-corpus.json records known misses.

export type Classification = { kind: InputKind; evidence: Evidence };

const UNKNOWN: Classification = { kind: "unknown", evidence: { kind: "none", confidence: "unknown" } };

const PERMISSION = /\b(allow|approve|permission|permit|authori[sz]e|grant)\b/i;
const CONFIRM_YN = /[[(]\s*y(es)?\s*\/\s*n(o)?\s*[\])]\s*:?\s*$/i;
const CONFIRM_WORDS = /\b(proceed|continue|confirm|go ahead|ok to|okay to)\b/i;
/** Yes/no about the agent's own next step ("Should I delete build/?"), not an open "which/what" question. */
const CONFIRM_START = /^(shall|should) i\b/i;

/** Last meaningful lines: code fences and `>` quotes removed, blank lines dropped. */
function tailLines(text: string, n: number): string[] {
  const lines: string[] = [];
  let fenced = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("```") || line.startsWith("~~~")) {
      fenced = !fenced;
      continue;
    }
    if (fenced || line === "" || line.startsWith(">")) continue;
    lines.push(line);
  }
  return lines.slice(-n);
}

export function classifyInput(preview: string | null): Classification {
  if (!preview) return UNKNOWN;
  const tail = tailLines(preview, 3);
  const last = tail[tail.length - 1];
  if (!last) return UNKNOWN;
  // A question that ends inside quotes is quoted text, not an ask.
  if (/\?\s*["'`\u201d\u2019]\s*\.?$/.test(last)) {
    return { kind: "unknown", evidence: { kind: "text_heuristic", confidence: "unknown", detail: "quoted_question" } };
  }
  const asks = /\?\s*$/.test(last) || CONFIRM_YN.test(last);
  if (!asks) {
    return { kind: "unknown", evidence: { kind: "text_heuristic", confidence: "unknown", detail: "no_trailing_question" } };
  }
  const window = tail.join("\n");
  if (PERMISSION.test(window)) {
    return { kind: "permission", evidence: { kind: "text_heuristic", confidence: "inferred", detail: "permission_words" } };
  }
  const sentence = last.split(/(?<=[.!])\s+/).pop() ?? last;
  if (CONFIRM_YN.test(last) || CONFIRM_WORDS.test(sentence) || CONFIRM_START.test(sentence)) {
    return { kind: "confirmation", evidence: { kind: "text_heuristic", confidence: "inferred", detail: "confirmation_words" } };
  }
  return { kind: "question", evidence: { kind: "text_heuristic", confidence: "inferred", detail: "trailing_question_mark" } };
}
