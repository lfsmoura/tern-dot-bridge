import type { SourceAdapter } from "../adapters/source.ts";
import type { Clock } from "../clock.ts";
import { iso } from "../clock.ts";
import type { Config } from "../config.ts";
import { markStale, reduceSnapshot, type ReducerConfig } from "../domain/reducer.ts";
import { DomainEventSchema } from "../domain/schema.ts";
import { EVENT_PRIORITY } from "../domain/types.ts";
import type { Outbox } from "../events/outbox.ts";
import type { ProjectResolver } from "../privacy/projects.ts";
import { redact } from "../privacy/redact.ts";
import type { ScopeRow, Store } from "../store/db.ts";
import type { ObservationBody, ObservationResponse } from "./schema.ts";

// Durable acceptance: lease check, dedupe, reduction, event storage and outbox
// fanout commit in one transaction before the observer hears "accepted".

type ObserverMeta = {
  instance: string;
  plugin_version: string;
  os: string;
  snapshots: number;
  leader_since_ms: number;
  clock_jumps: number;
  unattributed_signals: number;
  /** Snapshot build time inside Tern's 50 ms window budget, as the observer measured it. */
  timing?: { poll_ms: number; max_poll_ms: number } | null;
};

export class IngestService {
  readonly #store: Store;
  readonly #cfg: Config;
  readonly #clock: Clock;
  readonly #projects: ProjectResolver;
  readonly #outbox: Outbox;
  readonly #adapter: SourceAdapter;
  readonly #usernames: string[];

  constructor(o: { store: Store; config: Config; clock: Clock; projects: ProjectResolver; outbox: Outbox; adapter: SourceAdapter; usernames: string[] }) {
    this.#store = o.store;
    this.#cfg = o.config;
    this.#clock = o.clock;
    this.#projects = o.projects;
    this.#outbox = o.outbox;
    this.#adapter = o.adapter;
    this.#usernames = o.usernames;
  }

  get reducerConfig(): ReducerConfig {
    const s = this.#cfg.state;
    return { idle_debounce_ms: s.idle_debounce_ms, input_debounce_ms: s.input_debounce_ms, stale_after_ms: s.stale_after_ms };
  }

  #response(accepted: boolean, duplicate: boolean, role: "leader" | "standby"): ObservationResponse {
    return {
      accepted,
      duplicate,
      role,
      lease_ms: this.#cfg.observer.lease_ttl_ms,
      poll_ms: this.#cfg.observer.poll_interval_ms,
      heartbeat_ms: this.#cfg.observer.standby_heartbeat_ms,
      policy: {
        preview_roots: this.#projects.previewRoots(),
        exclude_programs: this.#cfg.projects.exclude_programs,
        reports: this.#cfg.projects.reports,
        deny_roots: this.#projects.denyRoots(),
      },
    };
  }

  ingest(body: ObservationBody): ObservationResponse {
    return this.#store.tx(() => {
      const now = this.#clock.now();
      const instance = body.observer.instance;
      const prior = this.#store.observationResult(instance, body.seq);
      if (prior) return { ...(JSON.parse(prior) as ObservationResponse), duplicate: true };

      const scopeId = body.scope.key;
      const scope: ScopeRow = this.#store.scope(scopeId) ?? {
        scope_id: scopeId, leader_instance: null, lease_epoch: 0, lease_expires_ms: 0, last_seq: -1,
        last_snapshot_ms: null, last_wall_ms: null, last_mono_ms: null, capabilities: null, observer: null, stale: 0,
      };
      const held = scope.leader_instance !== null && scope.leader_instance !== instance && scope.lease_expires_ms > now;
      if (held) {
        const res = this.#response(false, false, "standby");
        this.#store.recordObservation(instance, body.seq, scopeId, now, JSON.stringify(res));
        return res;
      }
      const meta: ObserverMeta =
        scope.leader_instance === instance && scope.observer
          ? JSON.parse(scope.observer)
          : { instance, plugin_version: body.observer.plugin_version, os: body.observer.os, snapshots: 0, leader_since_ms: now, clock_jumps: 0, unattributed_signals: 0 };
      if (scope.leader_instance !== instance) {
        scope.leader_instance = instance;
        scope.lease_epoch += 1;
        scope.last_seq = -1;
        scope.last_wall_ms = null;
        scope.last_mono_ms = null;
      } else if (body.seq <= scope.last_seq) {
        // Older than what this leader already delivered: never let it overwrite newer state.
        const res = this.#response(false, false, "leader");
        this.#store.recordObservation(instance, body.seq, scopeId, now, JSON.stringify(res));
        return res;
      }
      scope.lease_expires_ms = now + this.#cfg.observer.lease_ttl_ms;
      scope.last_seq = body.seq;

      if (body.kind === "snapshot") {
        if (scope.last_wall_ms !== null && scope.last_mono_ms !== null) {
          const drift = Math.abs(body.wall_ms - scope.last_wall_ms - (body.mono_ms - scope.last_mono_ms));
          if (drift > 5000) meta.clock_jumps += 1;
        }
        scope.last_wall_ms = body.wall_ms;
        scope.last_mono_ms = body.mono_ms;
        const afterGap = scope.last_snapshot_ms !== null && now - scope.last_snapshot_ms > this.#cfg.state.gap_after_ms;
        const baseline = meta.snapshots === 0 || afterGap;
        const progress = this.#store.observerProgress(instance) ?? {
          observer_instance: instance,
          last_signal_id: 0,
          dropped_signals: 0,
          failed_posts: 0,
          updated_ms: now,
        };
        this.#applySnapshot(
          body,
          scope,
          meta,
          { baseline, afterGap, leaderChanged: meta.snapshots === 0 && scope.last_snapshot_ms !== null },
          now,
          progress.last_signal_id,
        );
        for (const signal of body.signals) progress.last_signal_id = Math.max(progress.last_signal_id, signal.id);
        if (body.gap) {
          const dropped = Math.max(0, body.gap.dropped_signals - progress.dropped_signals);
          if (dropped > 0) this.#store.recordLoss("capture_gap", dropped, "observer dropped agent_finished signals", null, now);
          progress.dropped_signals = Math.max(progress.dropped_signals, body.gap.dropped_signals);
          progress.failed_posts = Math.max(progress.failed_posts, body.gap.failed_posts);
        }
        progress.updated_ms = now;
        this.#store.saveObserverProgress(progress);
        meta.snapshots += 1;
        scope.last_snapshot_ms = now;
        scope.stale = 0;
        scope.capabilities = JSON.stringify(body.capabilities);
      }
      if (body.timing) meta.timing = body.timing;
      scope.observer = JSON.stringify(meta);
      this.#store.saveScope(scope);
      const res = this.#response(true, false, "leader");
      this.#store.recordObservation(instance, body.seq, scopeId, now, JSON.stringify(res));
      return res;
    });
  }

  #applySnapshot(
    body: ObservationBody,
    scope: ScopeRow,
    meta: ObserverMeta,
    flags: { baseline: boolean; afterGap: boolean; leaderChanged: boolean },
    now: number,
    signalIdAfter: number,
  ) {
    const norm = this.#adapter.normalize(body, signalIdAfter);
    const excludedPrograms = new Set(this.#cfg.projects.exclude_programs);
    const agents = norm.agents.filter((a) => !excludedPrograms.has(a.program) && !this.#projects.resolve(a.cwd).excluded);
    const live = this.#store.liveSessions(scope.scope_id);
    // Sessions whose project was excluded since: end silently, nothing about them is exported.
    for (const s of live) {
      if (this.#projects.byId(s.project_id).excluded || excludedPrograms.has(s.program)) {
        this.#store.saveSession({ ...s, ended: true, freshness: "observation_lost", freshness_reason: "excluded_by_config" });
      }
    }
    const remaining = this.#store.liveSessions(scope.scope_id);
    const result = reduceSnapshot(
      {
        live: remaining,
        maxLifetime: (pane) => this.#store.maxLifetime(scope.scope_id, pane),
        project: (cwd) => {
          const p = this.#projects.resolve(cwd);
          return { project_id: p.project_id, preview: p.preview, directory_name: p.preview ? p.directory_name : null };
        },
        allowsText: (projectId) => this.#projects.byId(projectId).preview,
        preview: (text) => redact(text, { maxChars: this.#cfg.privacy.preview_max_chars, usernames: this.#usernames }).text,
      },
      {
        installation_id: this.#store.installationId,
        scope_id: scope.scope_id,
        observed_at: iso(now),
        baseline: flags.baseline,
        after_gap: flags.afterGap,
        leader_changed: flags.leaderChanged,
        agents,
        signals: norm.signals,
      },
      this.reducerConfig,
    );
    meta.unattributed_signals += result.unattributed_signals;
    const byId = new Map(result.sessions.map((s) => [s.session_id, s]));
    for (const s of result.sessions) this.#store.saveSession(s);
    for (const e of result.events) {
      DomainEventSchema.parse(e); // a reducer bug must fail the transaction, not store a malformed event
      const seq = this.#store.insertEvent(e, EVENT_PRIORITY[e.event_name]);
      this.#outbox.fanout(seq, e, e.session_id ? (byId.get(e.session_id) ?? null) : null, null, now);
    }
  }

  /** Marks sessions of silent scopes stale; returns scopes that just became stale. */
  sweep(): string[] {
    const now = this.#clock.now();
    const newlyStale: string[] = [];
    this.#store.tx(() => {
      for (const scope of this.#store.scopes()) {
        if (scope.last_snapshot_ms === null) continue;
        const changed = markStale(this.#store.liveSessions(scope.scope_id), iso(scope.last_snapshot_ms), iso(now), this.reducerConfig);
        for (const s of changed) this.#store.saveSession(s);
        if (now - scope.last_snapshot_ms >= this.#cfg.state.stale_after_ms && scope.stale === 0) {
          scope.stale = 1;
          this.#store.saveScope(scope);
          newlyStale.push(scope.scope_id);
        }
      }
    });
    return newlyStale;
  }
}
