import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { FakeClock } from "../src/clock.ts";
import { MockReceiver } from "../src/mock/receiver.ts";
import { Store } from "../src/store/db.ts";
import { at, INTRUDER_TOKEN, MockObserver, observe, subscribeParams, type TestBridge, testBridge } from "./bridge-harness.ts";

const opened: TestBridge[] = [];
async function open(overrides: Record<string, unknown> = {}, store?: Store) {
  const b = await testBridge(overrides, store);
  opened.push(b);
  return b;
}
after(async () => {
  for (const b of opened) await b.close().catch(() => {});
});

const waiting = (pane = 1, cwd = "/work/app", msg: string | null = null) => ({ pane, state: "waiting_input", cwd, last_message: msg });
const working = (pane = 1, cwd = "/work/app") => ({ pane, state: "working", cwd });

async function subscribe(
  b: TestBridge,
  types: Parameters<typeof subscribeParams>[1] = ["tern.session.input_required"],
  args: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  const r = await b.rpc("events/subscribe", subscribeParams(b, types, args, extra));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r;
}

/** Two snapshots one poll apart so the debounced waiting state is confirmed. */
async function confirmWaiting(b: TestBridge, o: MockObserver, agents = [waiting()]) {
  await observe(b, o.snapshot(agents));
  b.clock.advance(1000);
  await observe(b, o.snapshot(agents));
}

describe("discovery", () => {
  it("advertises events in server/discover and lists a webhook-only catalog", async () => {
    const b = await open();
    const d = await b.rpc("server/discover");
    assert.equal(d.status, 200);
    assert.deepEqual(at(d.json, "result.capabilities.events"), {});
    assert.deepEqual(at(d.json, "result.supportedVersions"), ["2026-07-28"]);
    const l = await b.rpc("events/list");
    const events = at(l.json, "result.events") as Array<{ name: string; delivery: string[]; inputSchema: { additionalProperties: boolean }; payloadSchema: object }>;
    assert.deepEqual(events.map((e) => e.name), ["tern.updates"]);
    for (const e of events) {
      assert.deepEqual(e.delivery, ["webhook"]);
      assert.equal(e.inputSchema.additionalProperties, false);
    }
  });

  it("exposes exactly five read-only tools with honest annotations", async () => {
    const b = await open();
    const r = await b.rpc("tools/list");
    const tools = at(r.json, "result.tools") as Array<{ name: string; annotations: Record<string, unknown> }>;
    assert.deepEqual(tools.map((t) => t.name).sort(), ["tern_get_bridge_health", "tern_get_input_request", "tern_get_session", "tern_list_events", "tern_list_sessions"]);
    for (const t of tools) {
      assert.equal(t.annotations.readOnlyHint, true);
      assert.equal(t.annotations.destructiveHint, false);
      assert.equal(t.annotations.openWorldHint, false);
      assert.doesNotMatch(t.name, /send|run|exec|approve|answer|reply|start|stop|interrupt|type|write|delete|kill/);
    }
  });
});

describe("subscription lifecycle", () => {
  it("verifies the callback, derives a deterministic client id and is idempotent under key reordering", async () => {
    const b = await open();
    const r1 = await subscribe(b, ["tern.session.input_required"], { min_confidence: "explicit", installation_id: b.store.installationId });
    const r2 = await b.rpc("events/subscribe", {
      ...subscribeParams(b, ["tern.session.input_required"], { installation_id: b.store.installationId, min_confidence: "explicit" }),
    });
    assert.equal(at(r1.json, "result.id"), at(r2.json, "result.id"));
    assert.equal(at(r1.json, "result.cursor"), null);
    assert.equal(at(r1.json, "result.truncated"), false);
    assert.match(String(at(r1.json, "result.refreshBefore")), /^2026-10-2\dT/);
    assert.equal(b.store.allSubscriptions().length, 1);
    assert.equal(b.receiver.received.length, 0, "verification is not an event");
  });

  it("rejects bad secrets, unknown events, extra arguments and non-webhook modes", async () => {
    const b = await open();
    const bad = await b.rpc("events/subscribe", { ...subscribeParams(b), delivery: { mode: "webhook", url: b.receiver.url, secret: "whsec_c2hvcnQ=" } });
    assert.equal(at(bad.json, "error.code"), -32602);
    const unknown = await b.rpc("events/subscribe", { ...subscribeParams(b), name: "tern.session.nope" });
    assert.equal(at(unknown.json, "error.code"), -32011);
    const extra = await b.rpc("events/subscribe", subscribeParams(b, ["tern.session.input_required"], { user_id: "someone-else" }));
    assert.equal(at(extra.json, "error.code"), -32602, "an arbitrary user_id never grants access");
    const poll = await b.rpc("events/subscribe", { ...subscribeParams(b), delivery: { mode: "poll", url: b.receiver.url, secret: b.receiver.secret } });
    assert.equal(at(poll.json, "error.code"), -32014);
  });

  it("returns CallbackEndpointError when verification fails", async () => {
    const b = await open();
    b.receiver.echoChallenge = false;
    const r = await b.rpc("events/subscribe", subscribeParams(b));
    assert.equal(at(r.json, "error.code"), -32015);
    assert.equal(at(r.json, "error.data.reason"), "challenge_failed");
    b.receiver.echoChallenge = true;
    b.receiver.failWith.push(500);
    const r2 = await b.rpc("events/subscribe", subscribeParams(b));
    assert.equal(at(r2.json, "error.data.reason"), "http_5xx");
    assert.equal(b.store.allSubscriptions().length, 0);
  });

  it("requires https callbacks unless simulation explicitly allows loopback", async () => {
    const b = await open({ simulation: { enabled: false }, events: { allow_insecure_callbacks: false } });
    const r = await b.rpc("events/subscribe", subscribeParams(b));
    assert.equal(at(r.json, "error.code"), -32602);
  });

  it("grants no more than the requested TTL (above the floor) and expires", async () => {
    const b = await open();
    const r = await subscribe(b, ["tern.session.input_required"], {}, { ttlMs: 600_000 });
    assert.equal(Date.parse(String(at(r.json, "result.refreshBefore"))) - b.clock.now(), 600_000);
    const floor = await subscribe(b, ["tern.session.completed"], {}, { ttlMs: 1000 });
    assert.equal(Date.parse(String(at(floor.json, "result.refreshBefore"))) - b.clock.now(), 300_000);
    const o = new MockObserver();
    b.clock.advance(301_000);
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 0);
    assert.equal(b.store.allSubscriptions()[0]!.status, "expired");
  });
});

describe("delivery", () => {
  it("delivers one signed input_required with a stable event id and proper envelope", async () => {
    const b = await open();
    const sub = await subscribe(b);
    const o = new MockObserver();
    await observe(b, o.snapshot([working()]));
    b.clock.advance(1000);
    await confirmWaiting(b, o);
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 1, "one alert for one unresolved request");
    const got = b.receiver.received[0]!;
    const body = got.body as Record<string, unknown>;
    assert.equal(got.subscriptionId, at(sub.json, "result.id"));
    assert.equal(got.webhookId, body.eventId);
    assert.deepEqual(Object.keys(body).sort(), ["cursor", "data", "eventId", "name", "timestamp"]);
    assert.equal(body.name, "tern.updates");
    assert.equal(at(body, "data.activity"), "waiting_input");
    assert.equal(at(body, "data.occurred_at"), null);
    assert.equal(at(body, "data.input_request.preview"), null);
    assert.equal(at(body, "data.navigation.deep_link"), null);
    assert.ok(Buffer.byteLength(JSON.stringify(body.data)) <= 8192);
  });

  it("applies filters server-side", async () => {
    const b = await open();
    const appId = b.core.projects.resolve("/work/app").project_id;
    await subscribe(b, ["tern.session.input_required"], { project_ids: [appId] });
    const o = new MockObserver();
    await confirmWaiting(b, o, [waiting(1, "/work/other")]);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 0, "non-matching project produces nothing");
    await confirmWaiting(b, o, [waiting(1, "/work/other"), waiting(2, "/work/app")]);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 1);
  });

  it("retries transient failures with the same event id and fresh signatures", async () => {
    const b = await open();
    await subscribe(b);
    b.receiver.failWith.push(503, 503);
    const o = new MockObserver();
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    b.clock.advance(120_000);
    await observe(b, o.snapshot([waiting()]));
    await b.delivery.runOnce();
    b.clock.advance(120_000);
    await observe(b, o.snapshot([waiting()]));
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 1);
    const row = { ...b.store.all<{ attempts: number; status: string }>("SELECT attempts, status FROM deliveries")[0]! };
    assert.deepEqual(row, { attempts: 3, status: "delivered" });
  });

  it("does not retry permanent failures and records them as dead letters", async () => {
    const b = await open();
    await subscribe(b);
    b.receiver.failWith.push(400);
    const o = new MockObserver();
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    const row = b.store.all<{ status: string }>("SELECT status FROM deliveries")[0]!;
    assert.equal(row.status, "dead");
    assert.ok(b.store.losses(0).some((l) => l.kind === "dead_letter"));
  });

  it("410 Gone deactivates the subscription", async () => {
    const b = await open();
    await subscribe(b);
    b.receiver.failWith.push(410);
    const o = new MockObserver();
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    assert.equal(b.store.allSubscriptions()[0]!.status, "revoked");
  });

  it("suppresses a queued alert whose request resolved before delivery", async () => {
    const b = await open();
    await subscribe(b);
    b.receiver.failWith.push(503);
    const o = new MockObserver();
    await confirmWaiting(b, o);
    await b.delivery.runOnce(); // fails, queued for retry
    b.clock.advance(1000);
    await observe(b, o.snapshot([working()])); // user answered meanwhile
    b.clock.advance(600_000);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 0);
    const row = { ...b.store.all<{ status: string; status_reason: string }>("SELECT status, status_reason FROM deliveries")[0]! };
    assert.deepEqual(row, { status: "suppressed", status_reason: "request_no_longer_pending" });
    assert.ok(b.store.eventsAfter(0, 100).some((e) => e.event.event_name === "tern.session.input_required"), "audit record kept");
  });

  it("holds an alert for a stale session, then labels it stale instead of claiming it is current", async () => {
    const b = await open();
    await subscribe(b);
    b.receiver.failWith.push(503);
    const o = new MockObserver();
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    b.clock.advance(60_000); // observer silent (Mac asleep)
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 1);
    assert.equal(at(b.receiver.received[0]!.body, "data.freshness"), "stale");
  });

  it("dual-signs during secret rotation, then stops", async () => {
    const b = await open();
    await subscribe(b);
    const old = b.receiver.secret;
    const rotated = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
    b.receiver.extraSecrets.push(rotated);
    const r = await b.rpc("events/subscribe", { ...subscribeParams(b), delivery: { mode: "webhook", url: b.receiver.url, secret: rotated } });
    assert.equal(r.status, 200);
    const o = new MockObserver();
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received[0]!.signatures, 2);
    assert.ok(old);
    b.clock.advance(11 * 60_000);
    await observe(b, o.snapshot([working()]));
    b.clock.advance(1000);
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.at(-1)!.signatures, 1);
  });

  it("unsubscribe stops delivery, cancels the queue, and is idempotent", async () => {
    const b = await open();
    await subscribe(b);
    b.receiver.failWith.push(503);
    const o = new MockObserver();
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    const params = subscribeParams(b);
    const u = await b.rpc("events/unsubscribe", { name: "tern.updates", arguments: params.arguments, delivery: { url: b.receiver.url } });
    assert.equal(u.status, 200);
    const again = await b.rpc("events/unsubscribe", { name: "tern.updates", arguments: params.arguments, delivery: { url: b.receiver.url } });
    assert.equal(again.status, 200);
    b.clock.advance(600_000);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 0);
    assert.equal(b.store.all<{ status: string }>("SELECT status FROM deliveries")[0]!.status, "canceled");
  });

  it("revoked access is not delivered from an old queue", async () => {
    const b = await open();
    await subscribe(b);
    b.receiver.failWith.push(503);
    const o = new MockObserver();
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    b.oauth.revokeAll();
    b.clock.advance(600_000);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 0);
    assert.equal(b.store.allSubscriptions()[0]!.status, "revoked");
  });

  it("disabling a project cancels its queued items", async () => {
    const b = await open();
    await subscribe(b);
    b.receiver.failWith.push(503);
    const o = new MockObserver();
    await confirmWaiting(b, o);
    await b.delivery.runOnce();
    const b2 = await open({ projects: { list: [{ root: "/work/app", label: "Example app", enabled: false }] } }, b.store);
    b2.clock.advance(600_000);
    await b2.delivery.runOnce();
    assert.equal(b2.store.all<{ status_reason: string }>("SELECT status_reason FROM deliveries")[0]!.status_reason, "scope_disabled");
  });

  it("digests low-priority bursts into one delivery after the window", async () => {
    const b = await open();
    await subscribe(b, ["tern.session.activity_digest"]);
    const o = new MockObserver();
    await observe(b, o.snapshot([working(1), working(2)]));
    b.clock.advance(1000);
    await observe(b, o.snapshot([working(1), working(2), working(3)]));
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 0, "nothing per poll");
    b.clock.advance(61_000);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 1);
    assert.deepEqual(at(b.receiver.received[0]!.body, "data.counts"), { "tern.session.discovered": 2, "tern.session.started": 1 });
  });

  it("at capacity drops low priority first and records every loss", async () => {
    const b = await open({ retention: { outbox_max_entries: 100 } });
    await subscribe(b);
    // fill with many distinct subscriptions' digests is slow; instead enqueue directly
    for (let i = 0; i < 150; i++) {
      b.store.enqueue({ subscription_id: "sub_x", event_id: `evt_${i}`, event_name: "tern.session.activity_digest", body: "{}", bytes: 2, priority: "low", session_id: null, project_id: null, input_request_id: null, next_attempt_ms: b.clock.now() + 1e9, created_ms: b.clock.now() });
    }
    b.core.outbox.enforceCapacity(b.clock.now());
    assert.equal(b.store.pendingStats().count, 100);
    assert.equal(b.store.losses(0).filter((l) => l.kind === "outbox_capacity").length, 50);
  });
});

describe("authorization", () => {
  it("another principal can neither read sessions nor subscribe", async () => {
    const b = await open();
    const o = new MockObserver();
    await observe(b, o.snapshot([working()]));
    const tools = await b.rpc("tools/call", { name: "tern_list_sessions", arguments: {} }, INTRUDER_TOKEN);
    assert.equal(at(tools.json, "result.isError"), true);
    const list = await b.rpc("events/list", {}, INTRUDER_TOKEN);
    assert.deepEqual(at(list.json, "result.events"), []);
    const sub = await b.rpc("events/subscribe", subscribeParams(b), INTRUDER_TOKEN);
    assert.equal(at(sub.json, "error.code"), -32012);
    const ses = b.store.sessions()[0]!.session_id;
    const get = await b.rpc("tools/call", { name: "tern_get_session", arguments: { session_id: ses } }, INTRUDER_TOKEN);
    assert.equal(at(get.json, "result.isError"), true);
  });

  it("missing or wrong tokens are refused on every listener", async () => {
    const b = await open();
    const local = await fetch(`http://127.0.0.1:${b.ports.local}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(local.status, 401);
    const pub = await fetch(`http://127.0.0.1:${b.ports.mcp}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer owner-local-token-0123456789abcdef" }, body: "{}" });
    assert.equal(pub.status, 401, "local tokens are not valid on the public listener");
    const ingest = await fetch(`http://127.0.0.1:${b.ports.ingest}/v1/observations`, { method: "POST", headers: { "content-type": "application/json", "x-tern-dot-observer": "1", authorization: "Bearer wrong-token-0123456789" }, body: "{}" });
    assert.equal(ingest.status, 401);
  });

  it("the ingestion endpoint refuses browser-origin, oversize and malformed requests", async () => {
    const b = await open();
    const base = `http://127.0.0.1:${b.ports.ingest}/v1/observations`;
    const h = { "content-type": "application/json", authorization: "Bearer ingest-test-token-0123456789abcdef", "x-tern-dot-observer": "1" };
    assert.equal((await fetch(base, { method: "POST", headers: { ...h, origin: "https://evil.example" }, body: "{}" })).status, 403);
    assert.equal((await fetch(base, { method: "POST", headers: { ...h, "x-tern-dot-observer": "0" }, body: "{}" })).status, 403);
    assert.equal((await fetch(base, { method: "POST", headers: { ...h, "content-type": "text/plain" }, body: "{}" })).status, 415);
    assert.equal((await fetch(base, { method: "POST", headers: h, body: "x".repeat(300_000) })).status, 413);
    assert.equal((await fetch(base, { method: "POST", headers: h, body: "{not json" })).status, 400);
    const o = new MockObserver();
    const s = o.snapshot([working()]);
    const bad = { ...s, agents: [{ ...s.agents[0], command: "rm -rf /" }] };
    assert.equal((await fetch(base, { method: "POST", headers: h, body: JSON.stringify(bad) })).status, 400, "unexpected fields are rejected");
    const status = await new Promise<number>((resolve) => {
      const req = httpRequest({ host: "127.0.0.1", port: b.ports.ingest, path: "/v1/observations", method: "POST", headers: { ...h, host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end("{}");
    });
    assert.equal(status, 403, "DNS-rebinding style Host headers are refused");
  });
});

describe("durability", () => {
  it("survives restarts before and after delivery without duplicate logical events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tern-dot-"));
    const clock = new FakeClock();
    const receiver = await new MockReceiver(clock).start();
    try {
      const path = join(dir, "bridge.db");
      const b1 = await testBridge({}, new Store(path), clock, receiver);
      await subscribe(b1);
      const o = new MockObserver();
      await observe(b1, o.snapshot([waiting()]));
      clock.advance(1000);
      const last = o.snapshot([waiting()]);
      assert.equal((await observe(b1, last)).status, 200);
      await b1.close(); // stop after durable acceptance, before any delivery attempt
      b1.store.close();

      const store2 = new Store(path);
      const b2 = await testBridge({}, store2, clock, receiver);
      await b2.delivery.runOnce();
      assert.equal(receiver.received.length, 1, "the accepted observation is delivered after restart");
      const again = await observe(b2, last); // observer retries the same snapshot
      assert.equal(at(again.json, "duplicate"), true);
      await b2.delivery.runOnce();
      assert.equal(receiver.received.length, 1, "retried ingress is not a new logical event");
      // Crash after the receiver acknowledged but before the receipt was recorded:
      store2.run("UPDATE deliveries SET status = 'pending'");
      await b2.close();
      store2.close();

      const store3 = new Store(path);
      const b3 = await testBridge({}, store3, clock, receiver);
      await b3.delivery.runOnce();
      assert.equal(receiver.received.length, 2, "at-least-once: resent");
      assert.equal(receiver.received[1]!.webhookId, receiver.received[0]!.webhookId, "same event id, so the receiver deduplicates");
      assert.equal(receiver.received[1]!.duplicate, true);
      await b3.delivery.runOnce();
      assert.equal(receiver.received.length, 2, "recorded receipt is not resent");
      await b3.close();
      store3.close();
    } finally {
      await receiver.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
