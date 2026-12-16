// The only place state is inferred. Pure and deterministic: given the same
// live sessions, snapshot and config it yields the same records and events
// (ids are hashes, time is the snapshot's observed_at). HTTP handlers and the
// store never interpret activity themselves.

import { publicCommand, publicRelPath } from "../privacy/redact.ts";
import { classifyInput } from "./classify.ts";
import { opaqueId } from "./ids.ts";
import type {
  Activity,
  AgentObservation,
  DomainEvent,
  DomainEventName,
  Evidence,
  FinishSignal,
  InputRequest,
  Outcome,
  SessionRecord,
  TurnReport,
  TurnWire,
} from "./types.ts";

export type ReducerConfig = {
  /** working → idle must persist this long (and across two snapshots) before it counts. */
  idle_debounce_ms: number;
  /** waiting_input must persist this long (and across two snapshots) before it counts. */
  input_debounce_ms: number;
  /** No snapshot for this long marks a scope's sessions stale. */
  stale_after_ms: number;
};

export type Snapshot = {
  installation_id: string;
  scope_id: string;
  /** Bridge receive time; Tern reports no occurrence times. */
  observed_at: string;
  /** First snapshot from a newly granted leader or after an observation gap: reconcile, don't announce starts. */
  baseline: boolean;
  after_gap: boolean;
  /** The leader instance changed since these sessions were last seen. */
  leader_changed: boolean;
  agents: AgentObservation[];
  signals: FinishSignal[];
};

export type ReduceContext = {
  /** Non-ended sessions of this scope. */
  live: SessionRecord[];
  /** Highest lifetime ever used for a pane in this scope (0 when none). */
  maxLifetime: (pane: string) => number;
  /** Project for a cwd, whether session detail may be stored, and the directory basename. */
  project: (cwd: string | null) => { project_id: string; preview: boolean; directory_name: string | null };
  /** Current detail policy for a stored project id (opt-out applies immediately). */
  allowsText: (projectId: string) => boolean;
  /** Redacts and bounds an opted-in preview. */
  preview: (text: string) => string;
};

export type ReduceResult = {
  sessions: SessionRecord[];
  events: DomainEvent[];
  unattributed_signals: number;
};

const ms = (iso: string) => Date.parse(iso);
const NO_OUTCOME = (generation: number): Outcome => ({
  status: "unknown",
  scope: null,
  evidence: { kind: "none", confidence: "unknown" },
  generation,
});

class Batch {
  readonly events: DomainEvent[] = [];
  readonly touched = new Map<string, SessionRecord>();
  readonly snap: Snapshot;
  constructor(snap: Snapshot) {
    this.snap = snap;
  }

  touch(s: SessionRecord) {
    this.touched.set(s.session_id, s);
  }

  emit(
    s: SessionRecord,
    name: DomainEventName,
    evidence: Evidence,
    extra: { previous?: Activity | null; detail?: DomainEvent["detail"]; input?: InputRequest | null; turn?: TurnReport | null } = {},
  ) {
    s.sequence += 1;
    this.touch(s);
    this.events.push({
      schema_version: 1,
      event_id: opaqueId("evt", this.snap.installation_id, s.session_id, s.sequence),
      event_name: name,
      installation_id: this.snap.installation_id,
      session_id: s.session_id,
      work_generation: s.work_generation,
      sequence: s.sequence,
      occurred_at: null,
      observed_at: this.snap.observed_at,
      after_gap: this.snap.after_gap,
      project_id: s.project_id,
      activity: s.activity,
      previous_activity: extra.previous ?? null,
      outcome: s.outcome.status === "unknown" && s.outcome.scope === null ? null : { ...s.outcome },
      freshness: s.freshness,
      evidence,
      input_request_id: extra.input?.id ?? s.input_request?.id ?? null,
      detail: extra.detail ?? {},
      turn: extra.turn ?? null,
    });
  }
}

function cleanTurn(raw: TurnWire, preview: (text: string) => string): TurnWire {
  const textOrNull = (value: string | null) => {
    if (!value) return null;
    const text = preview(value);
    return text || null;
  };
  const files: string[] = [];
  const seenFiles = new Set<string>();
  for (const file of raw.files) {
    const shown = publicRelPath(file, preview);
    if (shown && !seenFiles.has(shown)) {
      seenFiles.add(shown);
      files.push(shown);
      if (files.length >= 8) break;
    }
  }
  const commands: string[] = [];
  const seenCommands = new Set<string>();
  for (const command of raw.commands) {
    const shown = publicCommand(command, preview);
    if (shown && !seenCommands.has(shown)) {
      seenCommands.add(shown);
      commands.push(shown);
      if (commands.length >= 8) break;
    }
  }
  return { prompt: textOrNull(raw.prompt), assistant: textOrNull(raw.assistant), files, commands, source: raw.source };
}

const STATE: Evidence = { kind: "structured_state", confidence: "explicit" };

function newRequest(s: SessionRecord, obs: AgentObservation, ctx: ReduceContext, at: string): InputRequest {
  s.input_ordinal += 1;
  const allowed = ctx.project(obs.cwd).preview && obs.last_message ? ctx.preview(obs.last_message) : null;
  const cls = classifyInput(allowed);
  return {
    id: opaqueId("req", s.session_id, s.work_generation, s.input_ordinal),
    session_id: s.session_id,
    generation: s.work_generation,
    ordinal: s.input_ordinal,
    kind: cls.kind,
    kind_evidence: cls.evidence,
    state: "pending",
    state_reason: null,
    evidence: STATE,
    first_observed_at: at,
    last_observed_at: at,
    resolved_observed_at: null,
    text_hash: obs.last_message_hash,
    preview: allowed,
  };
}

function closeRequest(s: SessionRecord, state: "resolved" | "unknown", reason: string, at: string): InputRequest | null {
  const r = s.input_request;
  if (!r || r.state !== "pending") return null;
  r.state = state;
  r.state_reason = reason;
  r.resolved_observed_at = state === "resolved" ? at : null;
  return r;
}

function applyIdentity(s: SessionRecord, obs: AgentObservation, ctx: ReduceContext) {
  const project = ctx.project(obs.cwd);
  if (!project.preview) {
    s.directory_name = null;
    s.repo_name = null;
    s.git_branch = null;
    return;
  }
  if (project.directory_name) s.directory_name = project.directory_name;
  if (obs.repo_name) s.repo_name = obs.repo_name;
  if (obs.git_branch) s.git_branch = obs.git_branch;
}

function createSession(snap: Snapshot, ctx: ReduceContext, obs: AgentObservation): SessionRecord {
  const lifetime = ctx.maxLifetime(obs.pane) + 1;
  const session_id = opaqueId("ses", snap.installation_id, snap.scope_id, obs.pane, lifetime);
  const project = ctx.project(obs.cwd);
  return {
    session_id,
    scope_id: snap.scope_id,
    pane: obs.pane,
    lifetime,
    project_id: project.project_id,
    program: obs.program,
    model: obs.model,
    command_hash: obs.command_hash,
    first_seen_at: snap.observed_at,
    start_observed: !snap.baseline,
    activity: obs.activity,
    raw_state: obs.raw_state,
    activity_since: snap.observed_at,
    work_generation: obs.activity === "running" ? 1 : 0,
    outcome: NO_OUTCOME(obs.activity === "running" ? 1 : 0),
    freshness: "current",
    freshness_reason: null,
    last_seen_at: snap.observed_at,
    ended: false,
    continuity: "verified",
    delivery_error: obs.delivery_error,
    sequence: 0,
    pending: null,
    input_request: null,
    input_ordinal: 0,
    directory_name: project.preview ? project.directory_name : null,
    repo_name: project.preview ? obs.repo_name : null,
    git_branch: project.preview ? obs.git_branch : null,
    last_turn: null,
  };
}

/** Same pane, but a different program or an exited one running again: a new lifetime. */
function isNewLifetime(s: SessionRecord, obs: AgentObservation): string | null {
  if (s.command_hash && obs.command_hash && s.command_hash !== obs.command_hash) return "program_changed";
  if (s.activity === "exited" && obs.activity !== "exited" && obs.activity !== "unknown") return "process_restarted";
  return null;
}

function endSession(b: Batch, s: SessionRecord, reason: string, evidence: Evidence) {
  const at = b.snap.observed_at;
  const req = closeRequest(s, "unknown", "session_gone", at);
  s.ended = true;
  s.freshness = "observation_lost";
  s.freshness_reason = reason;
  b.emit(s, "tern.session.observation_lost", evidence, { detail: { lost_reason: reason }, input: req });
}

function applySignal(b: Batch, s: SessionRecord, sig: FinishSignal, consumed: Set<string>, ctx: ReduceContext) {
  const at = b.snap.observed_at;
  const prev = s.activity;
  const evidence: Evidence = { kind: "agent_finished_event", confidence: "explicit", detail: sig.result };
  if (sig.result === "closed") return; // handled with absence: the block is gone.
  if (sig.result === "done" || sig.result === "failed") {
    // A second turn result for a generation that already has one: a turn ran
    // entirely between polls. Count it without inventing when it started.
    let unobserved = false;
    if (s.outcome.generation === s.work_generation && s.outcome.status !== "unknown") {
      s.work_generation += 1;
      unobserved = true;
    }
    s.outcome = {
      status: sig.result === "done" ? "successful" : "failed",
      scope: "turn",
      evidence,
      generation: s.work_generation,
    };
    const req = closeRequest(s, "resolved", "turn_finished", at);
    s.activity = "idle";
    s.activity_since = at;
    s.pending = null;
    consumed.add(s.session_id);
    const turn: TurnReport | null =
      sig.turn && ctx.allowsText(s.project_id)
        ? { ...cleanTurn(sig.turn, ctx.preview), result: sig.result, generation: s.work_generation, observed_at: at }
        : null;
    s.last_turn = turn;
    b.emit(s, sig.result === "done" ? "tern.session.completed" : "tern.session.failed", evidence, {
      previous: prev,
      input: req,
      detail: { outcome_scope: "turn", unobserved_turn_start: unobserved },
      turn,
    });
    return;
  }
  // exited: the program ended; its outcome comes only from an exit status, if any.
  const req = closeRequest(s, "unknown", "session_exited", at);
  s.activity = "exited";
  s.activity_since = at;
  s.pending = null;
  consumed.add(s.session_id);
  s.outcome = { status: "unknown", scope: "process", evidence, generation: s.work_generation };
  b.emit(s, "tern.session.exited", evidence, { previous: prev, input: req, detail: { exit_status: null } });
}

function processOutcomeFromExit(status: number | null, generation: number): Outcome {
  const evidence: Evidence = { kind: "structured_state", confidence: "explicit", detail: "pane_exit_status" };
  if (status === null) return { status: "unknown", scope: "process", evidence: { kind: "none", confidence: "unknown" }, generation };
  if (status === 0) return { status: "unknown", scope: "process", evidence, generation }; // clean exit ≠ task success
  if (status === 130 || status === 143) {
    return { status: "canceled", scope: "process", evidence: { ...evidence, confidence: "inferred", detail: "signal_exit_status" }, generation };
  }
  return { status: "failed", scope: "process", evidence, generation };
}

function commit(b: Batch, s: SessionRecord, obs: AgentObservation, ctx: ReduceContext, signalled: boolean) {
  const at = b.snap.observed_at;
  const prev = s.activity;
  const next = obs.activity;
  s.activity = next;
  s.raw_state = obs.raw_state;
  s.activity_since = at;
  s.pending = null;
  const detail: DomainEvent["detail"] = {};
  if (b.snap.after_gap) detail.delayed = true;

  if (next === "running") {
    const resolved = closeRequest(s, "resolved", "work_resumed", at);
    if (prev === "idle" || prev === "exited" || s.work_generation === 0) {
      s.work_generation += 1;
      s.outcome = NO_OUTCOME(s.work_generation);
      detail.new_generation = true;
    }
    if (resolved) b.emit(s, "tern.session.input_resolved", STATE, { previous: prev, input: resolved, detail: { ...detail, reason: "work_resumed" } });
    b.emit(s, "tern.session.state_changed", STATE, { previous: prev, detail });
    return;
  }
  if (next === "waiting_input") {
    const r = s.input_request;
    // Back to waiting after an unrecognized state, same generation and same text: the same request, not a new alert.
    if (r && r.state === "pending" && r.generation === s.work_generation && r.text_hash === obs.last_message_hash) {
      r.last_observed_at = at;
      return;
    }
    s.input_request = newRequest(s, obs, ctx, at);
    b.emit(s, "tern.session.input_required", STATE, { previous: prev, input: s.input_request, detail });
    return;
  }
  if (next === "idle") {
    const resolved = closeRequest(s, "resolved", "became_idle", at);
    if (resolved) b.emit(s, "tern.session.input_resolved", STATE, { previous: prev, input: resolved, detail: { ...detail, reason: "became_idle" } });
    if (!signalled) b.emit(s, "tern.session.became_idle", STATE, { previous: prev, detail: { ...detail, outcome_known: false } });
    return;
  }
  if (next === "exited") {
    const req = closeRequest(s, "unknown", "session_exited", at);
    s.outcome = processOutcomeFromExit(obs.exit_status, s.work_generation);
    const failed = s.outcome.status === "failed";
    b.emit(s, failed ? "tern.session.failed" : "tern.session.exited", failed ? s.outcome.evidence : STATE, {
      previous: prev,
      input: req,
      detail: { ...detail, exit_status: obs.exit_status, outcome_scope: "process" },
    });
    return;
  }
  b.emit(s, "tern.session.state_changed", { kind: "structured_state", confidence: "unknown", detail: "unrecognized_state" }, {
    previous: prev,
    detail: { ...detail, raw_state: obs.raw_state.slice(0, 32) },
  });
}

function observe(b: Batch, s: SessionRecord, obs: AgentObservation, ctx: ReduceContext, cfg: ReducerConfig, signalled: boolean) {
  const at = b.snap.observed_at;
  s.last_seen_at = at;
  s.model = obs.model;
  s.delivery_error = obs.delivery_error;
  applyIdentity(s, obs, ctx);
  if (obs.command_hash) s.command_hash = obs.command_hash;
  if (b.snap.leader_changed) s.continuity = "uncertain";
  b.touch(s);
  if (s.freshness !== "current") {
    s.freshness = "current";
    s.freshness_reason = null;
    b.emit(s, "tern.session.observation_restored", STATE, { detail: { delayed: b.snap.after_gap } });
  }

  if (obs.activity === s.activity) {
    s.pending = null;
    if (obs.activity === "exited") {
      // The exit was reported (agent_finished or an earlier snapshot) before its status was known.
      // Once Tern reports a status, derive the process outcome once; a failure is still a failure.
      if (obs.exit_status !== null && s.outcome.scope === "process" && s.outcome.evidence.detail !== "pane_exit_status" && s.outcome.evidence.detail !== "signal_exit_status") {
        s.outcome = processOutcomeFromExit(obs.exit_status, s.work_generation);
        if (s.outcome.status === "failed") {
          b.emit(s, "tern.session.failed", s.outcome.evidence, { previous: "exited", detail: { exit_status: obs.exit_status, outcome_scope: "process", status_after_exit: true } });
        }
      }
      return;
    }
    const r = s.input_request;
    if (obs.activity === "waiting_input" && r) {
      r.last_observed_at = at;
      const changed = r.text_hash !== null && obs.last_message_hash !== null && r.text_hash !== obs.last_message_hash;
      if (changed && (r.state === "pending" || r.state === "unknown")) {
        r.state = "resolved";
        r.state_reason = "superseded";
        r.resolved_observed_at = at;
        s.input_request = newRequest(s, obs, ctx, at);
        b.emit(s, "tern.session.input_required", STATE, { previous: s.activity, input: s.input_request, detail: { update: "changed" } });
      } else if (r.state === "unknown") {
        r.state = "pending";
        r.state_reason = null;
      }
    }
    return;
  }

  const debounce = obs.activity === "idle" ? cfg.idle_debounce_ms : obs.activity === "waiting_input" ? cfg.input_debounce_ms : 0;
  if (debounce > 0 && !signalled) {
    const p = s.pending;
    if (!p || p.activity !== obs.activity) {
      s.pending = { activity: obs.activity, since: at, count: 1 };
      return;
    }
    p.count += 1;
    if (p.count < 2 || ms(at) - ms(p.since) < debounce) return;
  }
  commit(b, s, obs, ctx, signalled);
}

export function reduceSnapshot(ctx: ReduceContext, snap: Snapshot, cfg: ReducerConfig): ReduceResult {
  const b = new Batch(snap);
  const byPane = new Map<string, SessionRecord>();
  for (const s of ctx.live) byPane.set(s.pane, structuredClone(s));
  const seen = new Set<string>();
  const signalled = new Set<string>();
  const closed = new Set<string>();
  let unattributed = 0;

  for (const sig of snap.signals) {
    const s = byPane.get(sig.pane);
    if (!s) {
      unattributed += 1;
      continue;
    }
    if (sig.result === "closed") closed.add(sig.pane);
    applySignal(b, s, sig, signalled, ctx);
  }

  for (const obs of snap.agents) {
    if (seen.has(obs.pane)) continue; // a malformed duplicate row never splits one pane into two sessions
    seen.add(obs.pane);
    let s = byPane.get(obs.pane);
    if (s) {
      const reason = isNewLifetime(s, obs);
      if (reason) {
        endSession(b, s, reason, STATE);
        s = undefined;
      }
    }
    if (!s) {
      s = createSession(snap, ctx, obs);
      byPane.set(obs.pane, s);
      b.touch(s);
      const evidence: Evidence = snap.baseline
        ? { kind: "structured_state", confidence: "explicit", detail: "present_at_baseline" }
        : { kind: "structured_state", confidence: "explicit", detail: "appeared_during_continuous_observation" };
      b.emit(s, snap.baseline ? "tern.session.discovered" : "tern.session.started", evidence, {
        detail: { delayed: snap.after_gap },
      });
      if (s.activity === "waiting_input") {
        s.input_request = newRequest(s, obs, ctx, snap.observed_at);
        b.emit(s, "tern.session.input_required", STATE, { input: s.input_request, detail: { first_observation: true } });
      }
      continue;
    }
    observe(b, s, obs, ctx, cfg, signalled.has(s.session_id));
  }

  for (const s of byPane.values()) {
    if (s.ended || seen.has(s.pane)) continue;
    if (closed.has(s.pane)) {
      endSession(b, s, "removed", { kind: "agent_finished_event", confidence: "explicit", detail: "closed" });
    } else {
      endSession(b, s, s.activity === "exited" ? "disappeared_after_exit" : "disappeared", {
        kind: "absent_from_snapshot",
        confidence: "explicit",
      });
    }
  }

  return { sessions: [...b.touched.values()], events: b.events, unattributed_signals: unattributed };
}

/** Marks a silent scope's sessions stale. Last-known state stays as history; no per-session event. */
export function markStale(live: SessionRecord[], scopeLastSeen: string, now: string, cfg: ReducerConfig): SessionRecord[] {
  if (ms(now) - ms(scopeLastSeen) < cfg.stale_after_ms) return [];
  const out: SessionRecord[] = [];
  for (const s of live) {
    if (s.ended || s.freshness !== "current") continue;
    out.push({ ...s, freshness: "stale", freshness_reason: "observer_silent" });
  }
  return out;
}
