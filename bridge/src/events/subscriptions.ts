import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { canonicalJson, opaqueId } from "../domain/ids.ts";
import type { Store, SubscriptionRow } from "../store/db.ts";
import { CATALOG, SubscriptionArgs } from "./catalog.ts";
import { challengeNonce, type PostResult, signedHeaders, validateCallbackUrl, validSecret } from "./webhook-client.ts";

// events/subscribe and events/unsubscribe per the OpenAI MCP Events guide.
// Error codes: -32602 InvalidParams and -32015 CallbackEndpointError are
// documented by OpenAI. NotFound/Forbidden/ResourceExhausted/Unsupported use
// the draft's earlier -32011..-32014 sequence that -32015 belongs to
// [INFERENCE; see docs/compatibility.md].
export const ERR = { invalidParams: -32602, notFound: -32011, forbidden: -32012, exhausted: -32013, unsupported: -32014, callback: -32015 } as const;

export class EventsError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const SubscribeParams = z.looseObject({
  name: z.string().max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.looseObject({ mode: z.string().max(32), url: z.string().max(2048), secret: z.string().max(256).optional() }),
  cursor: z.string().max(512).nullable().optional(),
  ttlMs: z.number().int().nonnegative().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
});

const UnsubscribeParams = z.looseObject({
  name: z.string().max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.looseObject({ url: z.string().max(2048), mode: z.string().max(32).optional() }),
});

const ChallengeEcho = z.looseObject({ challenge: z.string().max(256) });

export type Poster = (url: string, body: string, headers: Record<string, string>, timeoutMs?: number) => Promise<PostResult>;

/** Bumped on every revocation; a subscribe that started before it must not commit. Shared with the CLI. */
export function bumpRevocationEpoch(store: Store, principal: string) {
  const key = `revocation_epoch:${principal}`;
  store.setMeta(key, String(Number(store.meta(key) ?? "0") + 1));
}

export class SubscriptionService {
  readonly #store: Store;
  readonly #cfg: Config;
  readonly #clock: Clock;
  readonly #post: Poster;
  readonly #authorized: (principal: string) => boolean;

  constructor(o: { store: Store; config: Config; clock: Clock; post: Poster; isAuthorized: (principal: string) => boolean }) {
    this.#store = o.store;
    this.#cfg = o.config;
    this.#clock = o.clock;
    this.#post = o.post;
    this.#authorized = o.isAuthorized;
  }

  #parseKey<S extends typeof SubscribeParams | typeof UnsubscribeParams>(principal: string, clientId: string, raw: unknown, schema: S) {
    if (!principal || !clientId || !this.#authorized(principal)) throw new EventsError(ERR.forbidden, "Forbidden");
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new EventsError(ERR.invalidParams, "Invalid params", { issues: parsed.error.issues.slice(0, 5).map((i) => i.path.join(".")) });
    const p = parsed.data as z.infer<S>;
    if (!CATALOG.some((e) => e.name === p.name)) throw new EventsError(ERR.notFound, "Unknown event", { kind: "event" });
    const args = SubscriptionArgs.safeParse(p.arguments ?? {});
    if (!args.success) throw new EventsError(ERR.invalidParams, "Arguments do not match inputSchema", { issues: args.error.issues.slice(0, 5).map((i) => i.path.join(".")) });
    if (args.data.installation_id && args.data.installation_id !== this.#store.installationId) {
      throw new EventsError(ERR.invalidParams, "Unknown installation_id");
    }
    const url = validateCallbackUrl(p.delivery.url, this.#cfg.events.allow_insecure_callbacks);
    if (!url) throw new EventsError(ERR.invalidParams, "delivery.url must be an https URL without credentials");
    const canonicalArgs = canonicalJson(args.data);
    const id = opaqueId("sub", principal, clientId);
    return { p, id, canonicalArgs };
  }

  #grant(ttl: number | null | undefined, now: number): number | null {
    const e = this.#cfg.events;
    if (ttl === null) return e.allow_no_expiry ? null : now + e.ttl_max_ms;
    if (ttl === undefined) return now + Math.min(e.ttl_default_ms, e.ttl_max_ms);
    // Never more than requested, except the floor that prevents refresh storms.
    return now + Math.max(e.ttl_min_ms, Math.min(ttl, e.ttl_max_ms));
  }

  async #verify(principal: string, id: string, url: string, secret: string, now: number) {
    const cached = this.#store.verifiedAt(principal, url);
    if (cached !== null && now - cached < this.#cfg.events.verification_cache_ms) return;
    const challenge = challengeNonce();
    const body = JSON.stringify({ type: "verification", challenge });
    const msgId = `msg_verification_${challengeNonce().slice(0, 16)}`;
    const res = await this.#post(url, body, signedHeaders(msgId, id, body, [secret], new Date(this.#clock.now())), this.#cfg.events.challenge_timeout_ms);
    if (!res.ok) throw new EventsError(ERR.callback, "CallbackEndpointError", { reason: res.category === "blocked_destination" || res.category === "invalid_url" ? "connection_refused" : res.category });
    let echoed = "";
    try {
      const parsed = ChallengeEcho.safeParse(JSON.parse(res.body));
      if (parsed.success) echoed = parsed.data.challenge;
    } catch {
      echoed = "";
    }
    const a = Buffer.from(echoed);
    const b = Buffer.from(challenge);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new EventsError(ERR.callback, "CallbackEndpointError", { reason: "challenge_failed" });
    this.#store.setVerified(principal, url, this.#clock.now());
  }

  async subscribe(principal: string, clientId: string, raw: unknown) {
    const { p, id, canonicalArgs } = this.#parseKey(principal, clientId, raw, SubscribeParams);
    if (p.delivery.mode !== "webhook") throw new EventsError(ERR.unsupported, "Unsupported delivery mode", { feature: "deliveryMode", value: p.delivery.mode });
    if (!validSecret(p.delivery.secret)) throw new EventsError(ERR.invalidParams, "delivery.secret must be whsec_ + base64 of 24-64 bytes");
    const secret = p.delivery.secret;
    const now = this.#clock.now();
    const atCapacity = () =>
      this.#store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM subscriptions WHERE id != ? AND status = 'active' AND (expires_ms IS NULL OR expires_ms > ?)",
        id, now,
      )!.n >= this.#cfg.events.max_subscriptions;
    const exhausted = () => new EventsError(ERR.exhausted, "Subscription limit reached", { limit: "subscriptions", max: this.#cfg.events.max_subscriptions });
    // Fail fast before posting a challenge; the commit below re-checks under the transaction.
    if (atCapacity()) throw exhausted();
    const epoch = this.#store.meta(`revocation_epoch:${principal}`);
    await this.#verify(principal, id, p.delivery.url, secret, now);
    const expires = this.#grant(p.ttlMs, now);
    // The challenge round-trip is outside any transaction; serialize the capacity,
    // revocation and replacement checks with the commit.
    this.#store.tx(() => {
      if (!this.#authorized(principal) || this.#store.meta(`revocation_epoch:${principal}`) !== epoch) {
        throw new EventsError(ERR.forbidden, "Forbidden", { reason: "access_revoked" });
      }
      if (atCapacity()) throw exhausted();
      const existing = this.#store.subscription(id);
      const rotated = existing && existing.secret !== secret;
      const row: SubscriptionRow = {
        id,
        principal,
        client_id: clientId,
        event_name: "tern.updates",
        arguments: canonicalArgs,
        url: p.delivery.url,
        secret,
        previous_secret: rotated ? existing.secret : (existing?.previous_secret ?? null),
        previous_secret_until_ms: rotated ? now + this.#cfg.events.rotation_grace_ms : (existing?.previous_secret_until_ms ?? null),
        created_ms: existing?.created_ms ?? now,
        refreshed_ms: now,
        expires_ms: expires,
        status: "active",
        status_reason: null,
        last_delivery_ms: existing?.last_delivery_ms ?? null,
        last_error: existing?.last_error ?? null,
        failed_since_ms: existing?.failed_since_ms ?? null,
      };
      this.#store.saveSubscription(row);
    });
    // No replay: events missed while unsubscribed are not recoverable through the protocol.
    return { id, refreshBefore: expires === null ? null : new Date(expires).toISOString(), cursor: null, truncated: false };
  }

  unsubscribe(principal: string, clientId: string, raw: unknown) {
    const { id } = this.#parseKey(principal, clientId, raw, UnsubscribeParams);
    const sub = this.#store.subscription(id);
    if (sub && sub.principal === principal && sub.client_id === clientId) this.end(sub, "unsubscribed", "client_unsubscribe");
    return {};
  }

  /** Ends a subscription and cancels everything still queued for it (kept for audit). */
  end(sub: SubscriptionRow, status: "unsubscribed" | "expired" | "revoked", reason: string) {
    const now = this.#clock.now();
    this.#store.tx(() => {
      this.#store.saveSubscription({ ...sub, status, status_reason: reason });
      this.#store.run(
        "UPDATE deliveries SET status = 'canceled', status_reason = ?, updated_ms = ? WHERE subscription_id = ? AND status = 'pending'",
        reason, now, sub.id,
      );
      this.#store.run(
        "DELETE FROM digest_claims WHERE delivery_id IN (SELECT id FROM deliveries WHERE subscription_id = ? AND status != 'pending')",
        sub.id,
      );
      this.#store.run("DELETE FROM digest_items WHERE subscription_id = ?", sub.id);
    });
  }

  expire() {
    const now = this.#clock.now();
    for (const sub of this.#store.allSubscriptions()) {
      if (sub.status === "active" && sub.expires_ms !== null && sub.expires_ms <= now) this.end(sub, "expired", "ttl_elapsed");
    }
  }

  revokePrincipal(principal: string, reason: string) {
    bumpRevocationEpoch(this.#store, principal);
    for (const sub of this.#store.allSubscriptions()) {
      if (sub.principal === principal && sub.status === "active") this.end(sub, "revoked", reason);
    }
  }
}
