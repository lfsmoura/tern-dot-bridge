import { ternWindowAdapter } from "./adapters/source.ts";
import { iso } from "./clock.ts";
import type { Core } from "./core.ts";
import { opaqueId } from "./domain/ids.ts";
import type { DomainEvent } from "./domain/types.ts";
import type { HealthData } from "./events/catalog.ts";

export const BRIDGE_VERSION = "0.2.0";
const DAY = 86_400_000;

export type HealthStatus = "ok" | "degraded" | "stale";

/** Non-secret diagnostic snapshot; error fields are categories only. */
export function healthReport(core: Core) {
  const { store, config, clock } = core;
  const now = clock.now();
  const scopes = store.scopes().map((s) => {
    const meta = s.observer ? JSON.parse(s.observer) : null;
    const age = s.last_snapshot_ms === null ? null : now - s.last_snapshot_ms;
    return {
      scope_id: s.scope_id,
      leader: s.lease_expires_ms > now ? "held" : "expired",
      last_snapshot_age_ms: age,
      freshness: age !== null && age <= config.state.stale_after_ms ? "current" : "stale",
      observer_plugin_version: meta?.plugin_version ?? null,
      observer_clock_jumps: meta?.clock_jumps ?? 0,
      unattributed_signals: meta?.unattributed_signals ?? 0,
      observer_snapshot_ms: meta?.timing ?? null,
      capabilities: ternWindowAdapter.capabilities(s.capabilities ? JSON.parse(s.capabilities) : null, config.projects.reports),
    };
  });
  const pending = store.pendingStats();
  const counts = store.deliveryCounts();
  const losses = store.losses(now - DAY);
  const subs = store.allSubscriptions();
  const active = subs.filter((s) => s.status === "active" && (s.expires_ms === null || s.expires_ms > now));
  const ratio = Math.max(pending.count / config.retention.outbox_max_entries, pending.bytes / config.retention.outbox_max_bytes);

  const reasons: string[] = [];
  if (scopes.length === 0) reasons.push("no_observer_seen");
  else if (scopes.every((s) => s.freshness === "stale")) reasons.push("observer_stale");
  if (!config.export_enabled) reasons.push("export_disabled");
  if (ratio >= config.retention.outbox_warn_ratio) reasons.push("outbox_near_capacity");
  if (losses.length > 0) reasons.push("losses_last_24h");
  if (active.some((s) => s.last_error)) reasons.push("subscription_delivery_errors");
  const status: HealthStatus = reasons.includes("no_observer_seen") || reasons.includes("observer_stale") ? "stale" : reasons.length ? "degraded" : "ok";

  return {
    status,
    reasons,
    generated_at: iso(now),
    bridge_version: BRIDGE_VERSION,
    session_reports: {
      mode: config.projects.reports,
      input_question_text: config.projects.reports === "off" ? "off" : "redacted_excerpt",
      turn_excerpt: config.projects.reports === "off" ? "off" : "redacted_excerpt",
      project_identity: config.projects.reports === "off" ? "off" : "directory_repo_branch",
    },
    installation_id: store.installationId,
    export_enabled: config.export_enabled,
    telemetry: false,
    replay: { supported: false, detail: "Event types return cursor null; use tern_list_events for retained history." },
    observers: scopes,
    queue: {
      pending: pending.count,
      pending_bytes: pending.bytes,
      oldest_pending_age_ms: pending.oldest_ms === null ? null : now - pending.oldest_ms,
      capacity_ratio: Math.round(ratio * 1000) / 1000,
      by_status: counts,
    },
    subscriptions: {
      active: active.length,
      items: active.map((s) => ({
        event_name: s.event_name,
        expires_at: s.expires_ms === null ? null : iso(s.expires_ms),
        last_delivery_at: s.last_delivery_ms === null ? null : iso(s.last_delivery_ms),
        last_error: s.last_error,
        failing_since: s.failed_since_ms === null ? null : iso(s.failed_since_ms),
      })),
    },
    losses_last_24h: losses.map((l) => ({ at: iso(l.at_ms), kind: l.kind, count: l.count })),
    retention_days: config.retention.history_days,
  };
}

/** Emits a rate-limited tern.bridge.health_changed when the status changes. */
export function checkHealth(core: Core, minIntervalMs = 15 * 60_000): DomainEvent | null {
  const { store, clock } = core;
  const report = healthReport(core);
  const now = clock.now();
  const last = store.meta("health_last");
  const prev: { status: HealthStatus; at: number } | null = last ? JSON.parse(last) : null;
  if (prev && prev.status === report.status) return null;
  if (!prev && report.status !== "ok" && report.reasons.includes("no_observer_seen")) {
    store.setMeta("health_last", JSON.stringify({ status: report.status, at: now }));
    return null; // a fresh install with no observer yet is not news
  }
  if (prev && now - prev.at < minIntervalMs) return null;
  const seq = Number(store.meta("health_seq") ?? "0") + 1;
  const event: DomainEvent = {
    schema_version: 1,
    event_id: opaqueId("evt", store.installationId, "health", seq),
    event_name: "tern.bridge.health_changed",
    installation_id: store.installationId,
    session_id: null,
    work_generation: null,
    sequence: seq,
    occurred_at: null,
    observed_at: iso(now),
    after_gap: false,
    project_id: null,
    activity: null,
    previous_activity: null,
    outcome: null,
    freshness: report.status === "stale" ? "stale" : "current",
    evidence: { kind: "observation_gap", confidence: "explicit" },
    input_request_id: null,
    detail: { status: report.status },
    turn: null,
  };
  const data: HealthData = {
    schema_version: 1,
    event_name: "tern.bridge.health_changed",
    installation_id: store.installationId,
    status: report.status,
    previous_status: prev?.status ?? null,
    reasons: report.reasons,
    observed_at: iso(now),
  };
  store.tx(() => {
    store.setMeta("health_seq", String(seq));
    store.setMeta("health_last", JSON.stringify({ status: report.status, at: now }));
    const eventSeq = store.insertEvent(event, "low");
    core.outbox.fanout(eventSeq, event, null, data, now);
  });
  return event;
}
