import type { Activity, AgentObservation, FinishSignal } from "../domain/types.ts";
import type { ObservationBody } from "../ingest/schema.ts";
import { sanitizeLabel } from "../privacy/redact.ts";

// Source adapters isolate source-version-specific meaning. The reducer only
// sees AgentObservation / FinishSignal; everything Tern-0.9.5-specific lives here.

export type CapabilityValue = "verified" | "declared_untested" | "unsupported" | "unknown";

export type CapabilityReport = {
  adapter: string;
  state_visibility: CapabilityValue;
  input_request_visibility: CapabilityValue;
  input_reason_visibility: CapabilityValue;
  /** Question text in `input_request.question` / `preview`, when session reports are on. Kind stays inferred. */
  input_question_text: CapabilityValue;
  transcript_support: CapabilityValue;
  /** Bounded turn excerpt (prompt, assistant tail, files, commands). Not a full transcript. */
  turn_excerpt: CapabilityValue;
  /** Directory basename, git repo basename and branch. */
  project_identity: CapabilityValue;
  terminal_outcome_visibility: CapabilityValue;
  exit_status_visibility: CapabilityValue;
  identity_quality: "scope_local_pane" | "unknown";
  cross_restart_continuity: "uncertain";
  coverage: string;
  notes: string[];
};

export interface SourceAdapter {
  readonly id: string;
  capabilities(observed?: ObservationBody["capabilities"] | null, reports?: "all" | "opt_in" | "off"): CapabilityReport;
  normalize(body: ObservationBody, signalIdAfter?: number): { agents: AgentObservation[]; signals: FinishSignal[] };
}

function shortName(value: string | null | undefined): string | null {
  if (!value) return null;
  const name = sanitizeLabel(value, 80);
  if (!name || name === "." || name === ".." || name.includes("/")) return null;
  return name;
}

function branchName(value: string | null | undefined): string | null {
  if (!value) return null;
  const name = sanitizeLabel(value, 80);
  if (!name || name.startsWith("/") || name.includes("..")) return null;
  return name;
}

const STATES: Record<string, Activity> = {
  working: "running",
  waiting_input: "waiting_input",
  idle: "idle",
  exited: "exited",
};

export const ternWindowAdapter: SourceAdapter = {
  id: "tern-window-agents@1",
  capabilities(observed, reports: "all" | "opt_in" | "off" = "all") {
    const detail = reports !== "off";
    const transcript = Boolean(observed?.transcript);
    return {
      adapter: this.id,
      state_visibility: "declared_untested",
      input_request_visibility: "declared_untested",
      input_reason_visibility: detail ? "declared_untested" : "unsupported",
      input_question_text: detail ? "declared_untested" : "unsupported",
      transcript_support: transcript ? "declared_untested" : "unsupported",
      turn_excerpt: !detail ? "unsupported" : transcript ? "declared_untested" : observed ? "unsupported" : "unknown",
      project_identity: detail ? "declared_untested" : "unsupported",
      terminal_outcome_visibility: observed?.agent_finished ? "declared_untested" : observed ? "unsupported" : "unknown",
      exit_status_visibility: observed?.exit_status ? "declared_untested" : "unknown",
      identity_quality: "scope_local_pane",
      cross_restart_continuity: "uncertain",
      coverage:
        "Tern agent blocks and omp typed in a shell (cx.agents:list). Other coding CLIs in plain shells are not observable.",
      notes: [
        "Turn outcome comes from the agent_finished window event declared in Tern 0.9.5 types (done/failed as the agent reported, scope: one turn).",
        "Input kind (question/permission/confirmation) is not structured; it is inferred from the question text. The text itself is input_request.question when session reports are on.",
        "Turn excerpts are a redacted tail: the last user prompt and assistant text in the omp transcript (last 40 messages), plus file and command names. Non-omp agents have no transcript; only Tern's last assistant message is available. Full transcripts are not exported.",
        "Project identity is the working-directory basename, plus the git repo basename and branch when cx.git:repo can read them. Absolute paths are not exported.",
        "Transitions that start and end between polls, or while Tern or the bridge is not running, may be unobservable.",
      ],
    };
  },
  normalize(body, signalIdAfter = 0) {
    const agents: AgentObservation[] = body.agents.map((a) => ({
      pane: String(a.pane),
      raw_state: a.state,
      activity: STATES[a.state] ?? "unknown",
      program: a.program,
      command_hash: a.command_hash,
      model: a.model,
      cwd: a.cwd,
      delivery_error: a.delivery_error,
      last_message_hash: a.state === "waiting_input" ? a.last_message_hash : null,
      last_message: a.state === "waiting_input" ? a.last_message : null,
      exit_status: a.state === "exited" ? a.exit_status : null,
      repo_name: shortName(a.repo_name),
      git_branch: branchName(a.git_branch),
    }));
    const signals: FinishSignal[] = [];
    for (const signal of body.signals) {
      if (signal.id <= signalIdAfter) continue;
      signals.push({
        pane: String(signal.pane),
        result: signal.result,
        observer_mono_ms: signal.mono_ms,
        turn: signal.turn
          ? {
              prompt: signal.turn.prompt,
              assistant: signal.turn.assistant,
              files: signal.turn.files,
              commands: signal.turn.commands,
              source: signal.turn.source,
            }
          : null,
      });
    }
    return { agents, signals };
  },
};
