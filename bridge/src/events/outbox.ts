import type { Config } from "../config.ts";
import { opaqueId } from "../domain/ids.ts";
import { EVENT_PRIORITY, type DomainEvent, type Priority, type SessionRecord } from "../domain/types.ts";
import { eventSummary, projectView, renderSessionEvent, sessionLabel } from "../privacy/export.ts";
import type { ProjectResolver } from "../privacy/projects.ts";
import type { Store, SubscriptionRow } from "../store/db.ts";
import { DIRECT, DigestData, HealthData, SessionEventData, SubscriptionArgs } from "./catalog.ts";

// Outbox: per-subscription delivery rows, inserted in the same transaction as
// the domain event. Delivery state is independent per subscription.

const RANK = { unknown: 0, inferred: 1, explicit: 2 } as const;

export function subscriptionMatches(sub: SubscriptionRow, e: DomainEvent, installationId: string): boolean {
  const args = SubscriptionArgs.parse(JSON.parse(sub.arguments));
  const type = DIRECT[e.event_name] ?? (e.session_id ? "tern.session.activity_digest" : null);
  if (!type || !args.types.includes(type)) return false;
  if (args.installation_id && args.installation_id !== installationId) return false;
  if (e.event_name === "tern.bridge.health_changed") return true;
  if (args.project_ids && (!e.project_id || !args.project_ids.includes(e.project_id))) return false;
  if (args.session_ids && (!e.session_id || !args.session_ids.includes(e.session_id))) return false;
  const confidence = e.outcome && e.event_name !== "tern.session.input_required" ? e.outcome.evidence.confidence : e.evidence.confidence;
  return RANK[confidence] >= RANK[args.min_confidence ?? "inferred"];
}

/** Serializes one tern.updates EventOccurrence body. Truncation happens before signing. */
export function occurrence(eventId: string, timestamp: string, data: unknown): string {
  return JSON.stringify({ eventId, name: "tern.updates", timestamp, data, cursor: null });
}

export class Outbox {
  readonly #store: Store;
  readonly #cfg: Config;
  readonly #projects: ProjectResolver;

  constructor(store: Store, cfg: Config, projects: ProjectResolver) {
    this.#store = store;
    this.#cfg = cfg;
    this.#projects = projects;
  }

  /** Renders a session event's data within the payload budget (drops the preview first). */
  renderData(e: DomainEvent, s: SessionRecord): SessionEventData | null {
    const data = SessionEventData.parse(renderSessionEvent(e, s, this.#projects));
    if (Buffer.byteLength(JSON.stringify(data)) <= this.#cfg.events.payload_max_bytes) return data;
    data.turn = null;
    if (data.input_request) {
      data.input_request.preview = null;
      data.input_request.question = null;
    }
    data.privacy.mode = "metadata_only";
    return Buffer.byteLength(JSON.stringify(data)) <= this.#cfg.events.payload_max_bytes ? data : null;
  }

  /** Called inside the ingestion transaction for every stored domain event. */
  fanout(seq: number, e: DomainEvent, s: SessionRecord | null, healthData: HealthData | null, now: number) {
    if (s && this.#projects.byId(s.project_id).excluded) return;
    const direct = DIRECT[e.event_name];
    const subs = this.#store.activeSubscriptions(now).filter((sub) => sub.event_name === "tern.updates" && subscriptionMatches(sub, e, this.#store.installationId));
    for (const sub of subs) {
      if (direct) {
        const data = healthData ?? (s ? this.renderData(e, s) : null);
        if (!data) {
          this.#store.recordLoss("payload_too_large", 1, e.event_name, sub.id, now);
          continue;
        }
        const body = occurrence(e.event_id, e.observed_at, data);
        this.#store.enqueue({
          subscription_id: sub.id,
          event_id: e.event_id,
          event_name: direct,
          body,
          bytes: Buffer.byteLength(body),
          priority: EVENT_PRIORITY[e.event_name],
          session_id: e.session_id,
          project_id: e.project_id,
          input_request_id: e.event_name === "tern.session.input_required" ? e.input_request_id : null,
          next_attempt_ms: now,
          created_ms: now,
        });
      } else if (s) {
        this.#store.run("INSERT OR IGNORE INTO digest_items (subscription_id, event_seq, added_ms) VALUES (?, ?, ?)", sub.id, seq, now);
      }
    }
    this.enforceCapacity(now);
  }

  /** Renders a claimed digest against current filters and project policy. */
  renderDigest(eventId: string, timestamp: string, sub: SubscriptionRow, eventSeqs: number[]): string | null {
    const args = SubscriptionArgs.parse(JSON.parse(sub.arguments));
    if (!args.types.includes("tern.session.activity_digest")) return null;
    const counts: Record<string, number> = {};
    const items: DigestData["items"] = [];
    let first = "";
    let last = "";
    for (const eventSeq of eventSeqs) {
      const stored = this.#store.eventBySeq(eventSeq);
      if (!stored) continue;
      const e = stored.event;
      const s = e.session_id ? this.#store.session(e.session_id) : null;
      if (!s || this.#projects.byId(s.project_id).excluded || !subscriptionMatches(sub, e, this.#store.installationId)) continue;
      counts[e.event_name] = (counts[e.event_name] ?? 0) + 1;
      first ||= e.observed_at;
      last = e.observed_at;
      if (items.length < 20) {
        const project = this.#projects.byId(s.project_id);
        items.push({
          event_name: e.event_name,
          session: { id: s.session_id, label: sessionLabel(s, project), project: projectView(s, project), agent: s.program },
          activity: e.activity,
          observed_at: e.observed_at,
          delayed: e.after_gap,
          summary: eventSummary(e, null),
        });
      }
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    if (total === 0) return null;
    const data = DigestData.parse({
      schema_version: 1,
      event_name: "tern.session.activity_digest",
      installation_id: this.#store.installationId,
      window: { from: first, to: last },
      counts,
      items,
      omitted_items: total - items.length,
      history_hint: "Call tern_list_events for the full bounded history.",
    });
    while (Buffer.byteLength(JSON.stringify(data)) > this.#cfg.events.payload_max_bytes && data.items.length > 0) {
      data.items.pop();
      data.omitted_items += 1;
    }
    return occurrence(eventId, timestamp, data);
  }

  /** Builds at most one digest per subscription whose oldest item has waited a full window. */
  buildDigests(now: number) {
    const window = this.#cfg.events.digest_window_ms;
    const due = this.#store.all<{ subscription_id: string; oldest: number }>(
      "SELECT subscription_id, MIN(added_ms) AS oldest FROM digest_items GROUP BY subscription_id HAVING MIN(added_ms) <= ?",
      now - window,
    );
    for (const { subscription_id } of due) {
      this.#store.tx(() => {
        const sub = this.#store.subscription(subscription_id);
        const rows = this.#store.all<{ event_seq: number }>("SELECT event_seq FROM digest_items WHERE subscription_id = ? ORDER BY event_seq", subscription_id);
        if (!sub || sub.status !== "active" || rows.length === 0) {
          this.#store.run("DELETE FROM digest_items WHERE subscription_id = ?", subscription_id);
          return;
        }
        const eventSeqs = rows.map((row) => row.event_seq);
        const eventId = opaqueId("evt", subscription_id, eventSeqs[0]!, eventSeqs[eventSeqs.length - 1]!);
        const timestamp = new Date(now).toISOString();
        const body = this.renderDigest(eventId, timestamp, sub, eventSeqs) ?? "{}";
        const deliveryId = this.#store.enqueue({
          subscription_id,
          event_id: eventId,
          event_name: "tern.session.activity_digest",
          body,
          bytes: Buffer.byteLength(body),
          priority: "low",
          session_id: null,
          project_id: null,
          input_request_id: null,
          next_attempt_ms: now,
          created_ms: now,
        });
        if (deliveryId !== null) {
          for (const eventSeq of eventSeqs) {
            this.#store.run("INSERT INTO digest_claims (delivery_id, event_seq) VALUES (?, ?)", deliveryId, eventSeq);
          }
        }
        this.#store.run("DELETE FROM digest_items WHERE subscription_id = ?", subscription_id);
        this.enforceCapacity(now);
      });
    }
  }

  /**
   * Overflow policy: above the bound, drop the oldest pending rows lowest priority
   * first (digests, then normal); high-priority rows may exceed the bound by 20%
   * before the oldest of them is dropped too. Every drop is recorded as a loss.
   */
  enforceCapacity(now: number) {
    const { outbox_max_entries: maxN, outbox_max_bytes: maxB } = this.#cfg.retention;
    const limits: Array<[Priority, number, number]> = [
      ["low", maxN, maxB],
      ["normal", maxN, maxB],
      ["high", Math.floor(maxN * 1.2), Math.floor(maxB * 1.2)],
    ];
    for (const [priority, n, b] of limits) {
      let stats = this.#store.pendingStats();
      while (stats.count > n || stats.bytes > b) {
        const victim = this.#store.get<{ id: number; subscription_id: string; event_name: string }>(
          "SELECT id, subscription_id, event_name FROM deliveries WHERE status = 'pending' AND priority = ? ORDER BY id LIMIT 1",
          priority,
        );
        if (!victim) break;
        this.#store.updateDelivery(victim.id, { status: "dropped", status_reason: "outbox_capacity", updated_ms: now });
        this.#store.run("DELETE FROM digest_claims WHERE delivery_id = ?", victim.id);
        this.#store.recordLoss("outbox_capacity", 1, victim.event_name, victim.subscription_id, now);
        stats = this.#store.pendingStats();
      }
    }
    const items = this.#store.get<{ n: number }>("SELECT COUNT(*) AS n FROM digest_items")!.n;
    if (items > maxN) {
      const excess = items - maxN;
      this.#store.run("DELETE FROM digest_items WHERE rowid IN (SELECT rowid FROM digest_items ORDER BY added_ms LIMIT ?)", excess);
      this.#store.recordLoss("digest_capacity", excess, "activity_digest", null, now);
    }
  }
}
