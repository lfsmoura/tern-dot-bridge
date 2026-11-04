import type { Activity, AgentObservation, FinishSignal } from "../domain/types.ts";
import type { ObservationBody } from "../ingest/schema.ts";

// Source adapters isolate source-version-specific meaning. The reducer only
// sees AgentObservation / FinishSignal; everything Tern-0.9.5-specific lives here.

export type CapabilityValue = "verified" | "declared_untested" | "unsupported" | "unknown";

export type CapabilityReport = {
  adapter: string;
  state_visibility: CapabilityValue;
  input_request_visibility: CapabilityValue;
  input_reason_visibility: CapabilityValue;
  transcript_support: CapabilityValue;
  terminal_outcome_visibility: CapabilityValue;
  exit_status_visibility: CapabilityValue;
  identity_quality: "scope_local_pane" | "unknown";
  cross_restart_continuity: "uncertain";
  coverage: string;
  notes: string[];
};

export interface SourceAdapter {
  readonly id: string;
  capabilities(observed?: ObservationBody["capabilities"] | null): CapabilityReport;
  normalize(body: ObservationBody, signalIdAfter?: number): { agents: AgentObservation[]; signals: FinishSignal[] };
}

const STATES: Record<string, Activity> = {
  working: "running",
  waiting_input: "waiting_input",
  idle: "idle",
  exited: "exited",
};

export const ternWindowAdapter: SourceAdapter = {
  id: "tern-window-agents@1",
  capabilities(observed) {
    return {
      adapter: this.id,
      state_visibility: "declared_untested",
      input_request_visibility: "declared_untested",
      input_reason_visibility: "unsupported",
      transcript_support: "unsupported",
      terminal_outcome_visibility: observed?.agent_finished ? "declared_untested" : observed ? "unsupported" : "unknown",
      exit_status_visibility: observed?.exit_status ? "declared_untested" : "unknown",
      identity_quality: "scope_local_pane",
      cross_restart_continuity: "uncertain",
      coverage:
        "Tern agent blocks and omp typed in a shell (cx.agents:list). Other coding CLIs in plain shells are not observable.",
      notes: [
        "Turn outcome comes from the agent_finished window event declared in Tern 0.9.5 types (done/failed as the agent reported, scope: one turn).",
        "Input reason (question/permission/confirmation) is not structured; it is inferred only from an opted-in preview.",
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
    }));
    const signals: FinishSignal[] = [];
    for (const signal of body.signals) {
      if (signal.id <= signalIdAfter) continue;
      signals.push({ pane: String(signal.pane), result: signal.result, observer_mono_ms: signal.mono_ms });
    }
    return { agents, signals };
  },
};
