// Canonical domain model. Activity, outcome and freshness are separate on
// purpose: an idle agent is not a successful one, and a stale record is not a
// current one. See docs/architecture.md#state-semantics.

export type Activity = "running" | "waiting_input" | "idle" | "exited" | "unknown";
export type OutcomeStatus = "successful" | "failed" | "canceled" | "unknown";
/** What an outcome actually covers. `turn`: one agent turn, as the agent reported it. `process`: the program's exit. */
export type OutcomeScope = "turn" | "process";
export type Freshness = "current" | "stale" | "observation_lost";
export type Confidence = "explicit" | "inferred" | "unknown";
export type Continuity = "verified" | "uncertain";

export type EvidenceKind =
  /** Tern `cx.agents:list()` state field. */
  | "structured_state"
  /** Tern `agent_finished` window event (`done`/`failed`/`exited`/`closed`). */
  | "agent_finished_event"
  /** The agent disappeared from a fresh snapshot. */
  | "absent_from_snapshot"
  /** The observer or bridge stopped observing. */
  | "observation_gap"
  /** Conservative text heuristic over an opted-in preview. */
  | "text_heuristic"
  | "none";

export type Evidence = { kind: EvidenceKind; confidence: Confidence; detail?: string };

export type Outcome = {
  status: OutcomeStatus;
  scope: OutcomeScope | null;
  evidence: Evidence;
  /** Work generation the outcome belongs to. */
  generation: number;
};

export type InputKind = "question" | "permission" | "confirmation" | "unknown";
export type InputState = "pending" | "resolved" | "unknown";

export type InputRequest = {
  id: string;
  session_id: string;
  generation: number;
  ordinal: number;
  kind: InputKind;
  kind_evidence: Evidence;
  state: InputState;
  state_reason: string | null;
  evidence: Evidence;
  first_observed_at: string;
  last_observed_at: string;
  resolved_observed_at: string | null;
  /** FNV-1a of the agent's last message as the observer saw it; never exported. */
  text_hash: string | null;
  /** Redacted, bounded preview; only stored when the project opted in. */
  preview: string | null;
};

export type AgentProgram = "omp" | "claude" | "codex" | "gemini" | "aider" | "opencode" | "other" | "unknown";

/** One agent as one observer snapshot saw it, after the source adapter normalized it. */
export type AgentObservation = {
  pane: string;
  raw_state: string;
  activity: Activity;
  program: AgentProgram;
  /** Hash of the launch command (or "shell" for omp typed at a prompt); identity hint only, never exported. */
  command_hash: string | null;
  model: string | null;
  cwd: string | null;
  delivery_error: boolean;
  last_message_hash: string | null;
  /** Only present when the observer's policy allowed it for this cwd. Untrusted. */
  last_message: string | null;
  /** Program exit status when Tern reports one for an exited agent pane. */
  exit_status: number | null;
  /** Basename of the git root, when the observer could read it. Never a path. */
  repo_name: string | null;
  /** Current git branch, when the observer could read it. */
  git_branch: string | null;
};

export type TurnSource = "transcript" | "last_message" | "none";

/** Bounded excerpt attached to a finish signal. Untrusted until the bridge redacts it. */
export type TurnWire = {
  prompt: string | null;
  assistant: string | null;
  files: string[];
  commands: string[];
  source: TurnSource;
};

/** Redacted turn excerpt stored on a session and on the completion event. */
export type TurnReport = TurnWire & {
  result: "done" | "failed";
  generation: number;
  observed_at: string;
};

export type FinishResult = "done" | "failed" | "exited" | "closed";
export type FinishSignal = { pane: string; result: FinishResult; observer_mono_ms: number | null; turn: TurnWire | null };

export type SessionRecord = {
  session_id: string;
  scope_id: string;
  pane: string;
  lifetime: number;
  project_id: string;
  program: AgentProgram;
  model: string | null;
  command_hash: string | null;
  first_seen_at: string;
  /** True only when the session appeared during continuous observation (not in a baseline). */
  start_observed: boolean;
  activity: Activity;
  raw_state: string;
  activity_since: string;
  work_generation: number;
  outcome: Outcome;
  freshness: Freshness;
  freshness_reason: string | null;
  last_seen_at: string;
  ended: boolean;
  continuity: Continuity;
  delivery_error: boolean;
  sequence: number;
  /** Debounce: an activity seen but not yet committed. */
  pending: { activity: Activity; since: string; count: number } | null;
  input_request: InputRequest | null;
  input_ordinal: number;
  /** Basename of the cwd when session detail is enabled. Not a path. */
  directory_name: string | null;
  repo_name: string | null;
  git_branch: string | null;
  /** Latest finished turn's redacted excerpt, or null when detail is off or none was captured. */
  last_turn: TurnReport | null;
};

export type DomainEventName =
  | "tern.session.discovered"
  | "tern.session.started"
  | "tern.session.state_changed"
  | "tern.session.input_required"
  | "tern.session.input_resolved"
  | "tern.session.became_idle"
  | "tern.session.completed"
  | "tern.session.failed"
  | "tern.session.exited"
  | "tern.session.observation_lost"
  | "tern.session.observation_restored"
  | "tern.bridge.health_changed";

export type Priority = "high" | "normal" | "low";

export const EVENT_PRIORITY: Record<DomainEventName, Priority> = {
  "tern.session.input_required": "high",
  "tern.session.failed": "high",
  "tern.session.completed": "normal",
  "tern.session.exited": "normal",
  "tern.session.discovered": "low",
  "tern.session.started": "low",
  "tern.session.state_changed": "low",
  "tern.session.input_resolved": "low",
  "tern.session.became_idle": "low",
  "tern.session.observation_lost": "low",
  "tern.session.observation_restored": "low",
  "tern.bridge.health_changed": "low",
};

/** Internal application record (schemas/domain-event.v1.json). Not a webhook envelope. */
export type DomainEvent = {
  schema_version: 1;
  event_id: string;
  event_name: DomainEventName;
  installation_id: string;
  session_id: string | null;
  work_generation: number | null;
  sequence: number;
  /** Source occurrence time; null because Tern does not report one. */
  occurred_at: null;
  observed_at: string;
  /** True when produced from the first snapshot after an observation gap. */
  after_gap: boolean;
  project_id: string | null;
  activity: Activity | null;
  previous_activity: Activity | null;
  outcome: Outcome | null;
  freshness: Freshness;
  evidence: Evidence;
  input_request_id: string | null;
  detail: Record<string, string | number | boolean | null>;
  /** Redacted excerpt for a completed or failed turn. Null on every other event. */
  turn: TurnReport | null;
};
