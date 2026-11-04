import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import type { Store } from "./store/db.ts";

const DAY = 86_400_000;

/**
 * Deletes history older than `history_days`. Events still referenced by a
 * pending delivery or digest are kept; pending deliveries are never deleted
 * here (the delivery worker expires them with a recorded loss first).
 */
export function runRetention(store: Store, cfg: Config, clock: Clock) {
  const now = clock.now();
  const cutoff = now - cfg.retention.history_days * DAY;
  return store.tx(() => {
    store.run("DELETE FROM digest_claims WHERE delivery_id IN (SELECT id FROM deliveries WHERE status != 'pending')");
    const events = store.run(
      `DELETE FROM events WHERE observed_ms < ?
         AND event_id NOT IN (SELECT event_id FROM deliveries WHERE status = 'pending')
         AND seq NOT IN (SELECT event_seq FROM digest_items)
         AND seq NOT IN (
           SELECT dc.event_seq FROM digest_claims dc
           JOIN deliveries d ON d.id = dc.delivery_id
           WHERE d.status = 'pending'
         )`,
      cutoff,
    ).changes;
    const deliveries = store.run("DELETE FROM deliveries WHERE status != 'pending' AND updated_ms < ?", cutoff).changes;
    const sessions = store.run("DELETE FROM sessions WHERE ended = 1 AND last_seen_ms < ?", cutoff).changes;
    store.run("DELETE FROM observations WHERE received_ms < ?", now - DAY);
    store.run("DELETE FROM observer_progress WHERE updated_ms < ?", now - DAY);
    store.run("DELETE FROM losses WHERE at_ms < ?", cutoff);
    store.run("DELETE FROM subscriptions WHERE status != 'active' AND refreshed_ms < ?", cutoff);
    store.run("DELETE FROM verifications WHERE verified_ms < ?", now - cfg.events.verification_cache_ms);
    return { events: Number(events), deliveries: Number(deliveries), sessions: Number(sessions) };
  });
}
