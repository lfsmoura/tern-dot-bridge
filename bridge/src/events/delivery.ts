import { z } from "zod";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { effectiveFreshness } from "../privacy/export.ts";
import type { ProjectResolver } from "../privacy/projects.ts";
import type { DeliveryRow, Store } from "../store/db.ts";
import { SessionEventData, SubscriptionArgs, type EventType } from "./catalog.ts";
import { subscriptionMatches, type Outbox } from "./outbox.ts";
import type { Poster, SubscriptionService } from "./subscriptions.ts";
import { signedHeaders } from "./webhook-client.ts";

// At-least-once delivery of idempotent logical events, per subscription.
// Before every attempt the queued item is reconciled with current state, so
// a revoked subscription, a disabled project or an already-answered request
// never produces a stale "needs you now".

type Decision = { kind: "send"; body: string } | { kind: "final"; status: DeliveryRow["status"]; reason: string; loss?: boolean } | { kind: "hold"; untilMs: number };

const RETRYABLE_STATUS = new Set([408, 425, 429]);
const StoredOccurrence = z.looseObject({ data: SessionEventData });
const StoredEnvelope = z.looseObject({ timestamp: z.string() });

export class DeliveryWorker {
  readonly #store: Store;
  readonly #cfg: Config;
  readonly #clock: Clock;
  readonly #projects: ProjectResolver;
  readonly #outbox: Outbox;
  readonly #subs: SubscriptionService;
  readonly #post: Poster;
  readonly #authorized: (principal: string) => boolean;
  readonly #random: () => number;
  readonly #inflight = new Set<number>();
  #timer: NodeJS.Timeout | null = null;
  #running = false;

  constructor(o: {
    store: Store;
    config: Config;
    clock: Clock;
    projects: ProjectResolver;
    outbox: Outbox;
    subscriptions: SubscriptionService;
    post: Poster;
    isAuthorized: (principal: string) => boolean;
    random?: () => number;
  }) {
    this.#store = o.store;
    this.#cfg = o.config;
    this.#clock = o.clock;
    this.#projects = o.projects;
    this.#outbox = o.outbox;
    this.#subs = o.subscriptions;
    this.#post = o.post;
    this.#authorized = o.isAuthorized;
    this.#random = o.random ?? Math.random;
  }

  /** Exponential backoff with jitter in [0.5, 1.0), capped. */
  backoff(attempt: number): number {
    const d = this.#cfg.delivery;
    const raw = d.base_backoff_ms * 2 ** Math.max(0, attempt - 1);
    return Math.min(d.max_backoff_ms, Math.round(raw * (0.5 + this.#random() / 2)));
  }

  #applyCurrentPrivacy(d: DeliveryRow, body: string): string {
    if (!d.project_id || this.#projects.byId(d.project_id).preview) return body;
    const occ = StoredOccurrence.safeParse(JSON.parse(body));
    if (!occ.success) return body;
    if (occ.data.data.input_request) {
      occ.data.data.input_request.preview = null;
      occ.data.data.input_request.question = null;
    }
    occ.data.data.turn = null;
    occ.data.data.privacy.mode = "metadata_only";
    return JSON.stringify(occ.data);
  }

  #decide(d: DeliveryRow, now: number): Decision {
    const sub = this.#store.subscription(d.subscription_id);
    if (!sub || sub.status !== "active") return { kind: "final", status: "canceled", reason: "subscription_inactive" };
    if (sub.expires_ms !== null && sub.expires_ms <= now) return { kind: "final", status: "canceled", reason: "subscription_expired" };
    if (!this.#authorized(sub.principal)) return { kind: "final", status: "canceled", reason: "principal_unauthorized" };
    if (!this.#cfg.export_enabled) return { kind: "hold", untilMs: now + 30_000 };
    const args = SubscriptionArgs.parse(JSON.parse(sub.arguments));
    if (!args.types.includes(d.event_name as EventType)) return { kind: "final", status: "canceled", reason: "event_type_deselected" };
    if (d.project_id && this.#projects.byId(d.project_id).excluded) return { kind: "final", status: "canceled", reason: "scope_disabled" };
    if (now - d.created_ms > this.#cfg.delivery.max_event_age_ms) return { kind: "final", status: "expired", reason: "max_event_age", loss: true };

    if (d.event_name === "tern.session.activity_digest") {
      const seqs = this.#store.all<{ event_seq: number }>("SELECT event_seq FROM digest_claims WHERE delivery_id = ? ORDER BY event_seq", d.id).map((r) => r.event_seq);
      const events = seqs.map((seq) => this.#store.eventBySeq(seq)?.event).filter((e) => e !== undefined);
      const inScope = events.filter((e) => !e.project_id || !this.#projects.byId(e.project_id).excluded);
      if (inScope.length === 0) return { kind: "final", status: "suppressed", reason: "scope_disabled" };
      const timestamp = StoredEnvelope.safeParse(JSON.parse(d.body));
      const body = this.#outbox.renderDigest(d.event_id, timestamp.success ? timestamp.data.timestamp : new Date(d.created_ms).toISOString(), sub, seqs);
      return body ? { kind: "send", body } : { kind: "final", status: "canceled", reason: "filter_changed" };
    }

    const stored = this.#store.eventById(d.event_id);
    if (stored && !subscriptionMatches(sub, stored.event, this.#store.installationId)) {
      return { kind: "final", status: "canceled", reason: "filter_changed" };
    }
    if (d.event_name !== "tern.session.input_required" || !d.session_id) {
      return { kind: "send", body: this.#applyCurrentPrivacy(d, d.body) };
    }

    const s = this.#store.session(d.session_id);
    const req = s?.input_request;
    // Only a still-pending request may alert; resolved, superseded or exited ("unknown") requests are history.
    if (!s || s.ended || !req || req.id !== d.input_request_id || req.state !== "pending") {
      return { kind: "final", status: "suppressed", reason: "request_no_longer_pending" };
    }
    const f = effectiveFreshness(s, this.#store.scope(s.scope_id), now, { stale_after_ms: this.#cfg.state.stale_after_ms, preview_max_chars: 0 });
    if (f.freshness === "current") return { kind: "send", body: this.#applyCurrentPrivacy(d, d.body) };
    // Stale: give the observer a chance to reconcile (wake, reconnect) before alerting.
    if (now - d.created_ms < this.#cfg.state.stale_hold_ms) return { kind: "hold", untilMs: now + 2000 };
    const occ = StoredOccurrence.parse(JSON.parse(d.body));
    occ.data.freshness = f.freshness;
    return { kind: "send", body: this.#applyCurrentPrivacy(d, JSON.stringify(occ)) };
  }

  #finish(d: DeliveryRow, status: DeliveryRow["status"], reason: string, now: number, loss: boolean, extra: Partial<DeliveryRow> = {}) {
    this.#store.tx(() => {
      this.#store.updateDelivery(d.id, { status, status_reason: reason, updated_ms: now, ...extra });
      this.#store.run("DELETE FROM digest_claims WHERE delivery_id = ?", d.id);
      if (loss) this.#store.recordLoss(status === "expired" ? "delivery_expired" : "dead_letter", 1, `${d.event_name}:${reason}`, d.subscription_id, now);
    });
  }

  async #attempt(d: DeliveryRow) {
    const now = this.#clock.now();
    const decision = this.#decide(d, now);
    if (decision.kind === "final") return this.#finish(d, decision.status, decision.reason, now, decision.loss ?? false);
    if (decision.kind === "hold") return this.#store.updateDelivery(d.id, { next_attempt_ms: decision.untilMs, hold_until_ms: decision.untilMs, updated_ms: now });

    const sub = this.#store.subscription(d.subscription_id)!;
    const secrets = [sub.secret];
    if (sub.previous_secret && sub.previous_secret_until_ms !== null && sub.previous_secret_until_ms > now) secrets.push(sub.previous_secret);
    // Fresh timestamp and signature per attempt; the event id never changes.
    const res = await this.#post(sub.url, decision.body, signedHeaders(d.event_id, sub.id, decision.body, secrets, new Date(now)));
    const after = this.#clock.now();
    const attempts = d.attempts + 1;
    if (res.ok) {
      this.#finish(d, "delivered", `http_${res.status}`, after, false, { attempts, last_error: null });
      this.#store.saveSubscription({ ...this.#store.subscription(sub.id)!, last_delivery_ms: after, last_error: null, failed_since_ms: null });
      return;
    }
    const category = res.category;
    const current = this.#store.subscription(sub.id)!;
    this.#store.saveSubscription({ ...current, last_error: category, failed_since_ms: current.failed_since_ms ?? after });
    if (res.status === 410) {
      this.#finish(d, "dead", "http_410_gone", after, true, { attempts, last_error: category });
      this.#subs.end(current, "revoked", "endpoint_gone");
      return;
    }
    if (res.status === 413) return this.#finish(d, "dead", "http_413_too_large", after, true, { attempts, last_error: category });
    const retryable =
      category === "timeout" || category === "connection_refused" || category === "tls_error" || category === "http_5xx" || (res.status !== null && RETRYABLE_STATUS.has(res.status));
    if (!retryable || attempts >= this.#cfg.delivery.max_attempts) {
      return this.#finish(d, "dead", retryable ? "max_attempts" : `non_retryable_${category}`, after, true, { attempts, last_error: category });
    }
    const wait = Math.min(this.#cfg.delivery.max_backoff_ms, Math.max(this.backoff(attempts), res.retryAfterMs ?? 0));
    this.#store.updateDelivery(d.id, { attempts, next_attempt_ms: after + wait, last_error: category, updated_ms: after });
  }

  /** One pass: expiry, digests, then due deliveries with bounded concurrency. */
  async runOnce(): Promise<number> {
    const now = this.#clock.now();
    this.#subs.expire();
    this.#outbox.buildDigests(now);
    const due = this.#store.dueDeliveries(now, this.#cfg.delivery.concurrency * 4).filter((d) => !this.#inflight.has(d.id));
    let started = 0;
    const queue = [...due];
    const lanes = Array.from({ length: Math.min(this.#cfg.delivery.concurrency, queue.length) }, async () => {
      for (let d = queue.shift(); d; d = queue.shift()) {
        this.#inflight.add(d.id);
        started += 1;
        try {
          await this.#attempt(d);
        } finally {
          this.#inflight.delete(d.id);
        }
      }
    });
    await Promise.all(lanes);
    return started;
  }

  start() {
    const loop = async () => {
      if (this.#running) return;
      this.#running = true;
      try {
        await this.runOnce();
      } catch (e) {
        process.stderr.write(`delivery pass failed: ${(e as Error).name}\n`);
      } finally {
        this.#running = false;
        if (this.#timer) this.#timer = setTimeout(loop, this.#cfg.delivery.poll_interval_ms);
      }
    };
    this.#timer = setTimeout(loop, 0);
  }

  stop() {
    clearTimeout(this.#timer ?? undefined);
    this.#timer = null;
  }
}
