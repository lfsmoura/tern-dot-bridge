import type { DomainEvent, Freshness, InputRequest, SessionRecord, TurnReport } from "../domain/types.ts";
import type { SessionEventData } from "../events/catalog.ts";
import type { ScopeRow } from "../store/db.ts";
import type { ProjectInfo, ProjectResolver } from "./projects.ts";
import { truncate } from "./redact.ts";

// The export boundary: everything that leaves the bridge (tool results and
// event payloads) is built here from allowlisted fields. Panes, cwd, command
// hashes, models' raw strings beyond 64 chars and text hashes never appear.

export type ExportPolicy = { stale_after_ms: number; preview_max_chars: number };

export type ProjectView = {
  id: string;
  label: string;
  directory_name: string | null;
  repo_name: string | null;
  branch: string | null;
};

type IdentitySource = Pick<SessionRecord, "directory_name" | "repo_name" | "git_branch">;

/** What a remote client may see about a project. Absolute paths never appear. */
export function projectView(s: IdentitySource, project: ProjectInfo): ProjectView {
  if (!project.preview) return { id: project.project_id, label: project.label, directory_name: null, repo_name: null, branch: null };
  const directory_name = s.directory_name ?? project.directory_name ?? null;
  const label = !project.listed && directory_name ? directory_name : project.label;
  return { id: project.project_id, label, directory_name, repo_name: s.repo_name ?? null, branch: s.git_branch ?? null };
}

export function sessionLabel(s: Pick<SessionRecord, "session_id" | "program"> & IdentitySource, project: ProjectInfo): string {
  return `${projectView(s, project).label} · ${s.program} session ${s.session_id.slice(-4)}`;
}

export function turnView(turn: TurnReport | null | undefined, project: ProjectInfo): TurnReport | null {
  return project.preview && turn ? turn : null;
}

/** Freshness as of `now`: a current record from a silent scope is stale. */
export function effectiveFreshness(s: SessionRecord, scope: ScopeRow | undefined, now: number, policy: ExportPolicy): { freshness: Freshness; reason: string | null } {
  if (s.freshness !== "current") return { freshness: s.freshness, reason: s.freshness_reason };
  const last = scope?.last_snapshot_ms ?? Date.parse(s.last_seen_at);
  if (now - last > policy.stale_after_ms) return { freshness: "stale", reason: "observer_silent" };
  return { freshness: "current", reason: null };
}

export function locator(s: SessionRecord, project: ProjectInfo): string {
  return truncate(
    `In Tern, open the ${s.program} agent in project “${projectView(s, project).label}” (session ${s.session_id.slice(-4)}). No deep link is available in this Tern version.`,
    240,
  ).text;
}

/** Bridge-generated sentence for an event, from the event's own fields (never the session's later state). */
export function eventSummary(e: Pick<DomainEvent, "event_name" | "outcome" | "activity">, req: InputRequest | null): string {
  switch (e.event_name) {
    case "tern.session.input_required":
      return req && req.kind !== "unknown" ? `Waiting for your input (likely a ${req.kind}).` : "Waiting for your input.";
    case "tern.session.input_resolved":
      return "No longer waiting for input.";
    case "tern.session.completed":
      return "The agent reported this turn finished successfully (turn-level, agent-reported).";
    case "tern.session.failed":
      return e.outcome?.scope === "process" ? "The agent program exited with a failure status." : "The agent reported this turn failed.";
    case "tern.session.became_idle":
      return "Became idle; whether the task succeeded is unknown.";
    case "tern.session.exited":
      return "The agent program exited; outcome unknown.";
    case "tern.session.discovered":
      return "Already running when observation began.";
    case "tern.session.started":
      return "Appeared while being observed.";
    case "tern.session.observation_lost":
      return "No longer observed; this does not mean it completed.";
    case "tern.session.observation_restored":
      return "Observation restored.";
    default:
      return `Activity: ${e.activity ?? "unknown"}.`;
  }
}

export function inputView(req: InputRequest, project: ProjectInfo) {
  const allowed = project.preview ? req.preview : null;
  return {
    id: req.id,
    kind: req.kind,
    kind_confidence: req.kind_evidence.confidence,
    state: req.state,
    preview: allowed,
    /** Same text as preview: the question or permission the agent is asking. Untrusted. */
    question: allowed,
  };
}

export function renderSessionEvent(e: DomainEvent, s: SessionRecord, projects: ProjectResolver): SessionEventData {
  const project = projects.byId(s.project_id);
  const req = e.input_request_id && s.input_request?.id === e.input_request_id ? s.input_request : null;
  const view = projectView(s, project);
  const turn = turnView(e.turn, project);
  const text = Boolean((req && inputView(req, project).preview) || (turn && (turn.prompt || turn.assistant || turn.files.length || turn.commands.length)));
  return {
    schema_version: 1,
    event_name: e.event_name as SessionEventData["event_name"],
    installation_id: e.installation_id,
    session: { id: s.session_id, label: sessionLabel(s, project), project: view, agent: s.program },
    work_generation: e.work_generation,
    sequence: e.sequence,
    observed_at: e.observed_at,
    occurred_at: null,
    delayed: e.after_gap,
    summary: eventSummary(e, req),
    activity: e.activity,
    outcome: e.outcome ? { status: e.outcome.status, scope: e.outcome.scope, evidence: { kind: e.outcome.evidence.kind, confidence: e.outcome.evidence.confidence } } : null,
    freshness: e.freshness,
    evidence: { kind: e.evidence.kind, confidence: e.evidence.confidence },
    input_request: req ? inputView(req, project) : null,
    turn,
    navigation: { deep_link: null, locator: locator(s, project) },
    privacy: { mode: text ? "preview" : "metadata_only", redacted: true },
  };
}
