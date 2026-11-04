import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { DomainEvent, Priority, SessionRecord } from "../domain/types.ts";

// One embedded SQLite file (WAL, synchronous=FULL). Every canonical state
// transition and its outbox rows commit in one IMMEDIATE transaction, so an
// ingestion 200 means the observation is durable.

const SCHEMA_VERSION = 2;

const DDL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS scopes (
  scope_id TEXT PRIMARY KEY,
  leader_instance TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  lease_expires_ms INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT -1,
  last_snapshot_ms INTEGER,
  last_wall_ms INTEGER,
  last_mono_ms REAL,
  capabilities TEXT,
  observer TEXT,
  stale INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS observations (
  observer_instance TEXT NOT NULL,
  seq INTEGER NOT NULL,
  scope_id TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (observer_instance, seq)
);
CREATE INDEX IF NOT EXISTS observations_received ON observations (received_ms);
CREATE TABLE IF NOT EXISTS observer_progress (
  observer_instance TEXT PRIMARY KEY,
  last_signal_id INTEGER NOT NULL,
  dropped_signals INTEGER NOT NULL,
  failed_posts INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  pane TEXT NOT NULL,
  lifetime INTEGER NOT NULL,
  ended INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  last_seen_ms INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_live ON sessions (scope_id, ended);
CREATE TABLE IF NOT EXISTS pane_lifetimes (
  scope_id TEXT NOT NULL, pane TEXT NOT NULL, max_lifetime INTEGER NOT NULL,
  PRIMARY KEY (scope_id, pane)
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  event_name TEXT NOT NULL,
  session_id TEXT,
  project_id TEXT,
  priority TEXT NOT NULL,
  observed_ms INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_observed ON events (observed_ms);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  client_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  previous_secret TEXT,
  previous_secret_until_ms INTEGER,
  created_ms INTEGER NOT NULL,
  refreshed_ms INTEGER NOT NULL,
  expires_ms INTEGER,
  status TEXT NOT NULL,
  status_reason TEXT,
  last_delivery_ms INTEGER,
  last_error TEXT,
  failed_since_ms INTEGER
);
CREATE TABLE IF NOT EXISTS verifications (
  principal TEXT NOT NULL, url TEXT NOT NULL, verified_ms INTEGER NOT NULL,
  PRIMARY KEY (principal, url)
);
CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  body TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  priority TEXT NOT NULL,
  session_id TEXT,
  project_id TEXT,
  input_request_id TEXT,
  status TEXT NOT NULL,
  status_reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_ms INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  hold_until_ms INTEGER,
  last_error TEXT,
  UNIQUE (subscription_id, event_id)
);
CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries (status, next_attempt_ms);
CREATE TABLE IF NOT EXISTS digest_claims (
  delivery_id INTEGER NOT NULL,
  event_seq INTEGER NOT NULL,
  PRIMARY KEY (delivery_id, event_seq)
);
CREATE TABLE IF NOT EXISTS digest_items (
  subscription_id TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  added_ms INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, event_seq)
);
CREATE INDEX IF NOT EXISTS digest_claims_event ON digest_claims (event_seq);
CREATE TABLE IF NOT EXISTS losses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  subscription_id TEXT,
  count INTEGER NOT NULL,
  detail TEXT NOT NULL
);
`;

export type ScopeRow = {
  scope_id: string;
  leader_instance: string | null;
  lease_epoch: number;
  lease_expires_ms: number;
  last_seq: number;
  last_snapshot_ms: number | null;
  last_wall_ms: number | null;
  last_mono_ms: number | null;
  capabilities: string | null;
  observer: string | null;
  stale: number;
};

export type ObserverProgressRow = {
  observer_instance: string;
  last_signal_id: number;
  dropped_signals: number;
  failed_posts: number;
  updated_ms: number;
};

export type SubscriptionStatus = "pending_verification" | "active" | "unsubscribed" | "expired" | "revoked";

export type SubscriptionRow = {
  id: string;
  principal: string;
  client_id: string;
  event_name: string;
  arguments: string;
  url: string;
  secret: string;
  previous_secret: string | null;
  previous_secret_until_ms: number | null;
  created_ms: number;
  refreshed_ms: number;
  expires_ms: number | null;
  status: SubscriptionStatus;
  status_reason: string | null;
  last_delivery_ms: number | null;
  last_error: string | null;
  failed_since_ms: number | null;
};

export type DeliveryStatus = "pending" | "delivered" | "dead" | "suppressed" | "canceled" | "expired" | "dropped";

export type DeliveryRow = {
  id: number;
  subscription_id: string;
  event_id: string;
  event_name: string;
  body: string;
  bytes: number;
  priority: Priority;
  session_id: string | null;
  project_id: string | null;
  input_request_id: string | null;
  status: DeliveryStatus;
  status_reason: string | null;
  attempts: number;
  next_attempt_ms: number;
  created_ms: number;
  updated_ms: number;
  hold_until_ms: number | null;
  last_error: string | null;
};

export type StoredEvent = { seq: number; event: DomainEvent };

type Row = Record<string, SQLInputValue>;

export class Store {
  readonly db: DatabaseSync;
  #depth = 0;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fresh = !existsSync(path);
      this.db = new DatabaseSync(path);
      if (fresh) chmodSync(path, 0o600);
    } else {
      this.db = new DatabaseSync(path);
    }
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    this.db.exec(DDL);
    const v = this.meta("schema_version");
    if (v === "1") {
      this.tx(() => {
        this.db.exec("ALTER TABLE subscriptions ADD COLUMN client_id TEXT NOT NULL DEFAULT ''");
        this.run("UPDATE subscriptions SET status = 'expired', status_reason = 'contract_changed' WHERE status IN ('active', 'pending_verification')");
        this.run("UPDATE deliveries SET status = 'canceled', status_reason = 'contract_changed' WHERE status = 'pending'");
        this.run("DELETE FROM digest_items");
        this.run("DELETE FROM digest_claims");
        this.setMeta("schema_version", String(SCHEMA_VERSION));
      });
    } else if (v === null) this.setMeta("schema_version", String(SCHEMA_VERSION));
    else if (Number(v) !== SCHEMA_VERSION) throw new Error(`unsupported store schema ${v}; expected ${SCHEMA_VERSION}`);
    if (this.meta("installation_id") === null) {
      this.setMeta("installation_id", `inst_${randomBytes(10).toString("hex")}`);
      this.setMeta("salt", randomBytes(32).toString("hex"));
    }
  }

  close() {
    this.db.close();
  }

  /** Runs `fn` in one IMMEDIATE transaction (nested calls join the outer one). */
  tx<T>(fn: () => T): T {
    if (this.#depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.#depth += 1;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.#depth -= 1;
    }
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  /** Positional values, or one object of named parameters (`:name` in SQL). */
  run(sql: string, ...params: SQLInputValue[] | [Row]) {
    return this.db.prepare(sql).run(...(params as SQLInputValue[]));
  }

  meta(key: string): string | null {
    return this.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)?.value ?? null;
  }
  setMeta(key: string, value: string) {
    this.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
  get installationId(): string {
    return this.meta("installation_id")!;
  }
  get salt(): string {
    return this.meta("salt")!;
  }

  // Scopes and observer leases --------------------------------------------
  scope(id: string): ScopeRow | undefined {
    return this.get<ScopeRow>("SELECT * FROM scopes WHERE scope_id = ?", id);
  }
  scopes(): ScopeRow[] {
    return this.all<ScopeRow>("SELECT * FROM scopes ORDER BY scope_id");
  }
  saveScope(s: ScopeRow) {
    this.run(
      `INSERT INTO scopes (scope_id, leader_instance, lease_epoch, lease_expires_ms, last_seq, last_snapshot_ms, last_wall_ms, last_mono_ms, capabilities, observer, stale)
       VALUES (:scope_id, :leader_instance, :lease_epoch, :lease_expires_ms, :last_seq, :last_snapshot_ms, :last_wall_ms, :last_mono_ms, :capabilities, :observer, :stale)
       ON CONFLICT(scope_id) DO UPDATE SET leader_instance = excluded.leader_instance, lease_epoch = excluded.lease_epoch,
         lease_expires_ms = excluded.lease_expires_ms, last_seq = excluded.last_seq, last_snapshot_ms = excluded.last_snapshot_ms,
         last_wall_ms = excluded.last_wall_ms, last_mono_ms = excluded.last_mono_ms, capabilities = excluded.capabilities,
         observer = excluded.observer, stale = excluded.stale`,
      s as unknown as Row,
    );
  }

  // Observation ledger (idempotent ingress) --------------------------------
  observationResult(instance: string, seq: number): string | null {
    return this.get<{ result: string }>("SELECT result FROM observations WHERE observer_instance = ? AND seq = ?", instance, seq)?.result ?? null;
  }
  recordObservation(instance: string, seq: number, scope: string, now: number, result: string) {
    this.run("INSERT INTO observations (observer_instance, seq, scope_id, received_ms, result) VALUES (?, ?, ?, ?, ?)", instance, seq, scope, now, result);
  }
  observerProgress(instance: string): ObserverProgressRow | undefined {
    return this.get<ObserverProgressRow>("SELECT * FROM observer_progress WHERE observer_instance = ?", instance);
  }
  saveObserverProgress(progress: ObserverProgressRow) {
    this.run(
      `INSERT INTO observer_progress (observer_instance, last_signal_id, dropped_signals, failed_posts, updated_ms)
       VALUES (:observer_instance, :last_signal_id, :dropped_signals, :failed_posts, :updated_ms)
       ON CONFLICT(observer_instance) DO UPDATE SET last_signal_id = excluded.last_signal_id,
         dropped_signals = excluded.dropped_signals, failed_posts = excluded.failed_posts, updated_ms = excluded.updated_ms`,
      progress as unknown as Row,
    );
  }

  // Sessions ---------------------------------------------------------------
  liveSessions(scope: string): SessionRecord[] {
    return this.all<{ data: string }>("SELECT data FROM sessions WHERE scope_id = ? AND ended = 0", scope).map((r) => JSON.parse(r.data));
  }
  allLiveSessions(): SessionRecord[] {
    return this.all<{ data: string }>("SELECT data FROM sessions WHERE ended = 0").map((r) => JSON.parse(r.data));
  }
  session(id: string): SessionRecord | null {
    const r = this.get<{ data: string }>("SELECT data FROM sessions WHERE session_id = ?", id);
    return r ? JSON.parse(r.data) : null;
  }
  sessions(): SessionRecord[] {
    return this.all<{ data: string }>("SELECT data FROM sessions ORDER BY ended ASC, last_seen_ms DESC, session_id ASC").map((r) => JSON.parse(r.data));
  }
  saveSession(s: SessionRecord) {
    this.run(
      `INSERT INTO sessions (session_id, scope_id, pane, lifetime, ended, project_id, last_seen_ms, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET ended = excluded.ended, project_id = excluded.project_id, last_seen_ms = excluded.last_seen_ms, data = excluded.data`,
      s.session_id, s.scope_id, s.pane, s.lifetime, s.ended ? 1 : 0, s.project_id, Date.parse(s.last_seen_at), JSON.stringify(s),
    );
    this.run(
      `INSERT INTO pane_lifetimes (scope_id, pane, max_lifetime) VALUES (?, ?, ?)
       ON CONFLICT(scope_id, pane) DO UPDATE SET max_lifetime = MAX(max_lifetime, excluded.max_lifetime)`,
      s.scope_id, s.pane, s.lifetime,
    );
  }
  maxLifetime(scope: string, pane: string): number {
    return this.get<{ m: number }>("SELECT max_lifetime AS m FROM pane_lifetimes WHERE scope_id = ? AND pane = ?", scope, pane)?.m ?? 0;
  }

  // Events -----------------------------------------------------------------
  insertEvent(e: DomainEvent, priority: Priority): number {
    const existing = this.get<{ seq: number }>("SELECT seq FROM events WHERE event_id = ?", e.event_id);
    if (existing) return existing.seq;
    const r = this.run(
      "INSERT INTO events (event_id, event_name, session_id, project_id, priority, observed_ms, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      e.event_id, e.event_name, e.session_id, e.project_id, priority, Date.parse(e.observed_at), JSON.stringify(e),
    );
    return Number(r.lastInsertRowid);
  }
  eventsAfter(seq: number, limit: number): StoredEvent[] {
    return this.all<{ seq: number; data: string }>("SELECT seq, data FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?", seq, limit).map((r) => ({
      seq: r.seq,
      event: JSON.parse(r.data),
    }));
  }
  eventBySeq(seq: number): StoredEvent | null {
    const r = this.get<{ seq: number; data: string }>("SELECT seq, data FROM events WHERE seq = ?", seq);
    return r ? { seq: r.seq, event: JSON.parse(r.data) } : null;
  }
  eventById(eventId: string): StoredEvent | null {
    const r = this.get<{ seq: number; data: string }>("SELECT seq, data FROM events WHERE event_id = ?", eventId);
    return r ? { seq: r.seq, event: JSON.parse(r.data) } : null;
  }
  eventBounds(): { min: number | null; max: number | null } {
    return this.get<{ min: number | null; max: number | null }>("SELECT MIN(seq) AS min, MAX(seq) AS max FROM events")!;
  }
  sessionEvents(sessionId: string, limit: number): StoredEvent[] {
    return this.all<{ seq: number; data: string }>("SELECT seq, data FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?", sessionId, limit).map((r) => ({
      seq: r.seq,
      event: JSON.parse(r.data),
    }));
  }

  // Subscriptions ----------------------------------------------------------
  subscription(id: string): SubscriptionRow | undefined {
    return this.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", id);
  }
  activeSubscriptions(now: number): SubscriptionRow[] {
    return this.all<SubscriptionRow>("SELECT * FROM subscriptions WHERE status = 'active' AND (expires_ms IS NULL OR expires_ms > ?)", now);
  }
  allSubscriptions(): SubscriptionRow[] {
    return this.all<SubscriptionRow>("SELECT * FROM subscriptions ORDER BY created_ms");
  }
  saveSubscription(s: SubscriptionRow) {
    this.run(
      `INSERT INTO subscriptions (id, principal, client_id, event_name, arguments, url, secret, previous_secret, previous_secret_until_ms, created_ms, refreshed_ms, expires_ms, status, status_reason, last_delivery_ms, last_error, failed_since_ms)
       VALUES (:id, :principal, :client_id, :event_name, :arguments, :url, :secret, :previous_secret, :previous_secret_until_ms, :created_ms, :refreshed_ms, :expires_ms, :status, :status_reason, :last_delivery_ms, :last_error, :failed_since_ms)
       ON CONFLICT(id) DO UPDATE SET client_id = excluded.client_id, event_name = excluded.event_name,
         arguments = excluded.arguments, url = excluded.url, secret = excluded.secret, previous_secret = excluded.previous_secret,
         previous_secret_until_ms = excluded.previous_secret_until_ms, refreshed_ms = excluded.refreshed_ms, expires_ms = excluded.expires_ms,
         status = excluded.status, status_reason = excluded.status_reason, last_delivery_ms = excluded.last_delivery_ms,
         last_error = excluded.last_error, failed_since_ms = excluded.failed_since_ms`,
      s as unknown as Row,
    );
  }
  verifiedAt(principal: string, url: string): number | null {
    return this.get<{ v: number }>("SELECT verified_ms AS v FROM verifications WHERE principal = ? AND url = ?", principal, url)?.v ?? null;
  }
  setVerified(principal: string, url: string, at: number) {
    this.run(
      "INSERT INTO verifications (principal, url, verified_ms) VALUES (?, ?, ?) ON CONFLICT(principal, url) DO UPDATE SET verified_ms = excluded.verified_ms",
      principal, url, at,
    );
  }

  // Deliveries -------------------------------------------------------------
  enqueue(d: Omit<DeliveryRow, "id" | "status" | "status_reason" | "attempts" | "updated_ms" | "hold_until_ms" | "last_error">): number | null {
    const r = this.run(
      `INSERT OR IGNORE INTO deliveries (subscription_id, event_id, event_name, body, bytes, priority, session_id, project_id, input_request_id, status, attempts, next_attempt_ms, created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      d.subscription_id, d.event_id, d.event_name, d.body, d.bytes, d.priority, d.session_id, d.project_id, d.input_request_id, d.next_attempt_ms, d.created_ms, d.created_ms,
    );
    return Number(r.changes) > 0 ? Number(r.lastInsertRowid) : null;
  }
  dueDeliveries(now: number, limit: number): DeliveryRow[] {
    return this.all<DeliveryRow>(
      "SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_ms <= ? ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, id LIMIT ?",
      now, limit,
    );
  }
  delivery(id: number): DeliveryRow | undefined {
    return this.get<DeliveryRow>("SELECT * FROM deliveries WHERE id = ?", id);
  }
  updateDelivery(id: number, patch: Partial<DeliveryRow>) {
    const keys = Object.keys(patch);
    if (keys.length === 0) return;
    this.run(`UPDATE deliveries SET ${keys.map((k) => `${k} = :${k}`).join(", ")} WHERE id = :id`, { ...patch, id } as unknown as Row);
  }
  pendingStats(): { count: number; bytes: number; oldest_ms: number | null } {
    return this.get<{ count: number; bytes: number; oldest_ms: number | null }>(
      "SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes, MIN(created_ms) AS oldest_ms FROM deliveries WHERE status = 'pending'",
    )!;
  }
  deliveryCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.all<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM deliveries GROUP BY status")) out[r.status] = r.n;
    return out;
  }

  recordLoss(kind: string, count: number, detail: string, subscriptionId: string | null, now: number) {
    this.run("INSERT INTO losses (at_ms, kind, subscription_id, count, detail) VALUES (?, ?, ?, ?, ?)", now, kind, subscriptionId, count, detail);
  }
  losses(sinceMs: number): Array<{ at_ms: number; kind: string; subscription_id: string | null; count: number; detail: string }> {
    return this.all("SELECT at_ms, kind, subscription_id, count, detail FROM losses WHERE at_ms >= ? ORDER BY id DESC LIMIT 100", sinceMs);
  }
}
