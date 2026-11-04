import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { FakeClock } from "../src/clock.ts";
import { ConfigSchema } from "../src/config.ts";
import { SubscriptionService } from "../src/events/subscriptions.ts";
import { MockReceiver } from "../src/mock/receiver.ts";
import { Store } from "../src/store/db.ts";
import { at, MockObserver, observe, subscribeParams, type TestBridge, testBridge } from "./bridge-harness.ts";
import { harness, step } from "./helpers.ts";

const opened: TestBridge[] = [];
after(async () => {
  for (const b of opened) await b.close().catch(() => {});
});

describe("reducer edge cases", () => {
  it("an exit status that arrives after agent_finished(exited) still reports the process failure", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: 1, state: "working" }]);
    step(h, o, [{ pane: 1, state: "exited", exit_status: null }], 1000, [{ pane: 1, result: "exited", mono_ms: 1 }]);
    assert.equal(h.names().at(-1), "tern.session.exited");
    step(h, o, [{ pane: 1, state: "exited", exit_status: 2 }]);
    assert.equal(h.names().at(-1), "tern.session.failed");
    step(h, o, [{ pane: 1, state: "exited", exit_status: 2 }]);
    assert.equal(h.names().filter((n) => n === "tern.session.failed").length, 1, "reported once");
  });

  it("waiting → unrecognized state → waiting with the same text is the same request", () => {
    const h = harness({ state: { input_debounce_ms: 0 } });
    const o = new MockObserver();
    step(h, o, [{ pane: 1, state: "waiting_input", last_message: "Proceed?" }]);
    step(h, o, [{ pane: 1, state: "compacting" }]);
    step(h, o, [{ pane: 1, state: "waiting_input", last_message: "Proceed?" }]);
    assert.equal(h.names().filter((n) => n === "tern.session.input_required").length, 1);
  });
});

describe("delivery reconciliation", () => {
  it("does not alert for a request whose agent exited before delivery", async () => {
    const b = await testBridge({ state: { input_debounce_ms: 0 } });
    opened.push(b);
    await b.rpc("events/subscribe", subscribeParams(b));
    b.receiver.failWith.push(503);
    const o = new MockObserver();
    await observe(b, o.snapshot([{ pane: 1, state: "waiting_input", cwd: "/work/app" }]));
    await b.delivery.runOnce();
    b.clock.advance(1000);
    await observe(b, o.snapshot([{ pane: 1, state: "exited", cwd: "/work/app" }]));
    b.clock.advance(120_000);
    await b.delivery.runOnce();
    assert.equal(b.receiver.received.length, 0);
  });

  it("removing a project from the config stops its exports, also after a restart", async () => {
    const store = new Store(":memory:");
    const b1 = await testBridge({ state: { input_debounce_ms: 0 } }, store);
    opened.push(b1);
    await b1.rpc("events/subscribe", subscribeParams(b1));
    b1.receiver.failWith.push(503);
    const o = new MockObserver();
    await observe(b1, o.snapshot([{ pane: 1, state: "waiting_input", cwd: "/work/other" }]));
    await b1.delivery.runOnce();
    const b2 = await testBridge({ projects: { list: [{ root: "/work/app", label: "Example app" }] } }, store);
    opened.push(b2);
    b2.clock.advance(120_000);
    await b2.delivery.runOnce();
    assert.equal(b2.store.all<{ status_reason: string }>("SELECT status_reason FROM deliveries")[0]!.status_reason, "scope_disabled");
    const list = await b2.rpc("tools/call", { name: "tern_list_sessions", arguments: { scope: "all" } });
    assert.equal(at(list.json, "result.structuredContent.total"), 0);
  });
});

describe("subscription vs revocation race", () => {
  it("a subscribe whose verification straddles a revocation does not commit", async () => {
    const store = new Store(":memory:");
    const clock = new FakeClock();
    const config = ConfigSchema.parse({ simulation: { enabled: true }, events: { allow_insecure_callbacks: true } });
    let subs: SubscriptionService;
    subs = new SubscriptionService({
      store,
      config,
      clock,
      isAuthorized: (p) => p === "owner",
      post: async (_url, body) => {
        subs.revokePrincipal("owner", "oauth_access_revoked"); // revocation lands mid-verification
        return { ok: true, status: 200, body: JSON.stringify({ challenge: JSON.parse(body).challenge }), retryAfterMs: null };
      },
    });
    const secret = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
    await assert.rejects(
      subs.subscribe("owner", "client-a", { name: "tern.updates", arguments: { types: ["tern.session.input_required"] }, delivery: { mode: "webhook", url: "http://127.0.0.1:9/hook", secret } }),
      (e: { code?: number }) => e.code === -32012,
    );
    assert.equal(store.activeSubscriptions(clock.now()).length, 0);
  });
});

describe("observation retry idempotency", () => {
  it("applies a retained finish signal only once when a later sequence retries it", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: 1, state: "working" }]);
    const done = o.signal({ pane: 1, result: "done", mono_ms: 10 });
    step(h, o, [{ pane: 1, state: "idle" }], 1000, [done]);
    step(h, o, [{ pane: 1, state: "idle" }], 1000, [done]);

    const completed = h.events().filter((event) => event.event_name === "tern.session.completed");
    assert.equal(completed.length, 1);
    assert.equal(h.store.sessions()[0]!.work_generation, 1);
  });

  it("records only the increase in a retried cumulative dropped-signal counter", () => {
    const h = harness();
    const o = new MockObserver();
    const gap = { dropped_signals: 3, failed_posts: 1, since_mono_ms: 10 };
    step(h, o, [{ pane: 1, state: "working" }], 1000, [], gap);
    step(h, o, [{ pane: 1, state: "working" }], 1000, [], gap);

    const losses = h.store.losses(0).filter((loss) => loss.kind === "capture_gap");
    assert.equal(losses.length, 1);
    assert.equal(losses[0]!.count, 3);
  });

  it("rejects the previous observation wire version", async () => {
    const b = await testBridge();
    opened.push(b);
    const o = new MockObserver();
    const res = await observe(b, { ...o.snapshot([]), schema_version: 1 });
    assert.equal(res.status, 400);
    assert.equal(at(res.json, "error"), "invalid_observation");
  });
});

describe("current delivery policy", () => {
  it("removes a queued preview after preview export is disabled", async () => {
    const store = new Store(":memory:");
    const clock = new FakeClock();
    const receiver = await new MockReceiver(clock).start();
    const message = "CAPTURED MESSAGE MUST NOT LEAVE";
    try {
      const b1 = await testBridge({ state: { input_debounce_ms: 0 } }, store, clock, receiver);
      await b1.rpc("events/subscribe", subscribeParams(b1));
      receiver.failWith.push(503);
      const o = new MockObserver();
      await observe(b1, o.snapshot([{ pane: 1, state: "waiting_input", cwd: "/work/secret", last_message: message }]));
      await b1.delivery.runOnce();
      await b1.close();

      const b2 = await testBridge(
        { state: { input_debounce_ms: 0 }, projects: { list: [{ root: "/work/secret", label: "Secret", preview: false }] } },
        store,
        clock,
        receiver,
      );
      clock.advance(120_000);
      await b2.delivery.runOnce();
      await b2.close();

      assert.equal(receiver.received.length, 1);
      const body = receiver.received[0]!.body;
      assert.equal(at(body, "data.input_request.preview"), null);
      assert.equal(at(body, "data.privacy.mode"), "metadata_only");
      assert.ok(!JSON.stringify(body).includes(message));
    } finally {
      await receiver.stop();
      store.close();
    }
  });

  it("rebuilds a claimed digest with current project scope and counts", async () => {
    const store = new Store(":memory:");
    const clock = new FakeClock();
    const receiver = await new MockReceiver(clock).start();
    try {
      const b1 = await testBridge({}, store, clock, receiver);
      await b1.rpc("events/subscribe", subscribeParams(b1, ["tern.session.activity_digest"]));
      const o = new MockObserver();
      await observe(b1, o.snapshot([{ pane: 1, state: "working", cwd: "/work/app" }, { pane: 2, state: "working", cwd: "/work/other" }]));
      clock.advance(61_000);
      receiver.failWith.push(503);
      await b1.delivery.runOnce();
      await b1.close();

      const b2 = await testBridge(
        { projects: { list: [{ root: "/work/app", label: "Example app", enabled: false }, { root: "/work/other", label: "Other" }] } },
        store,
        clock,
        receiver,
      );
      clock.advance(120_000);
      await b2.delivery.runOnce();
      await b2.close();

      assert.equal(receiver.received.length, 1);
      const body = receiver.received[0]!.body;
      assert.deepEqual(at(body, "data.counts"), { "tern.session.discovered": 1 });
      assert.equal((at(body, "data.items") as Array<{ session: { project: { label: string } } }>).every((item) => item.session.project.label === "Other"), true);
    } finally {
      await receiver.stop();
      store.close();
    }
  });

  it("suppresses a claimed digest when its only project is disabled", async () => {
    const store = new Store(":memory:");
    const clock = new FakeClock();
    const receiver = await new MockReceiver(clock).start();
    try {
      const b1 = await testBridge({}, store, clock, receiver);
      await b1.rpc("events/subscribe", subscribeParams(b1, ["tern.session.activity_digest"]));
      const o = new MockObserver();
      await observe(b1, o.snapshot([{ pane: 1, state: "working", cwd: "/work/app" }]));
      clock.advance(61_000);
      receiver.failWith.push(503);
      await b1.delivery.runOnce();
      await b1.close();

      const b2 = await testBridge({ projects: { list: [{ root: "/work/app", label: "Example app", enabled: false }] } }, store, clock, receiver);
      clock.advance(120_000);
      await b2.delivery.runOnce();
      await b2.close();

      assert.equal(receiver.received.length, 0);
      assert.deepEqual({ ...store.get<{ status: string; status_reason: string }>("SELECT status, status_reason FROM deliveries")! }, {
        status: "suppressed",
        status_reason: "scope_disabled",
      });
      assert.equal(store.get<{ n: number }>("SELECT COUNT(*) AS n FROM digest_claims")!.n, 0);
    } finally {
      await receiver.stop();
      store.close();
    }
  });
});

describe("one subscription per client", () => {
  it("delivers selected types through tern.updates and cancels a queued deselected type on replacement", async () => {
    const b = await testBridge({ state: { input_debounce_ms: 0 } });
    opened.push(b);
    const first = await b.rpc("events/subscribe", subscribeParams(b, ["tern.session.input_required", "tern.session.failed"]));
    const id = at(first.json, "result.id");
    const o = new MockObserver();
    await observe(b, o.snapshot([{ pane: 1, state: "waiting_input", cwd: "/work/app", last_message: "First?" }]));
    await b.delivery.runOnce();
    await observe(b, o.snapshot([{ pane: 1, state: "working", cwd: "/work/app" }]));
    await observe(b, o.snapshot([{ pane: 1, state: "working", cwd: "/work/app" }], [{ pane: 1, result: "failed", mono_ms: 10 }]));
    await b.delivery.runOnce();
    assert.deepEqual(b.receiver.received.map((received) => at(received.body, "data.event_name")), ["tern.session.input_required", "tern.session.failed"]);
    assert.equal(b.receiver.received.every((r) => at(r.body, "name") === "tern.updates"), true);

    await observe(b, o.snapshot([{ pane: 1, state: "working", cwd: "/work/app" }]));
    await observe(b, o.snapshot([{ pane: 1, state: "waiting_input", cwd: "/work/app", last_message: "Second?" }]));
    const replaced = await b.rpc("events/subscribe", subscribeParams(b, ["tern.session.failed"]));
    assert.equal(at(replaced.json, "result.id"), id);
    assert.equal(b.store.activeSubscriptions(b.clock.now()).length, 1);
    await b.delivery.runOnce();
    assert.deepEqual(b.receiver.received.map((received) => at(received.body, "data.event_name")), ["tern.session.input_required", "tern.session.failed"]);
    assert.ok(b.store.all<{ status_reason: string }>("SELECT status_reason FROM deliveries").some((d) => d.status_reason === "event_type_deselected"));
  });

  it("serializes capacity commits for concurrent clients", async () => {
    const store = new Store(":memory:");
    const clock = new FakeClock();
    const config = ConfigSchema.parse({ simulation: { enabled: true }, events: { allow_insecure_callbacks: true, max_subscriptions: 1 } });
    let arrived = 0;
    const both = Promise.withResolvers<void>();
    const service = new SubscriptionService({
      store,
      config,
      clock,
      isAuthorized: (principal) => principal === "owner",
      post: async (_url, body) => {
        arrived += 1;
        if (arrived === 2) both.resolve();
        await both.promise;
        return { ok: true, status: 200, body: JSON.stringify({ challenge: JSON.parse(body).challenge }), retryAfterMs: null };
      },
    });
    const secret = `whsec_${Buffer.alloc(32, 2).toString("base64")}`;
    const raw = (port: number) => ({ name: "tern.updates", arguments: { types: ["tern.session.failed"] }, delivery: { mode: "webhook", url: `http://127.0.0.1:${port}/hook`, secret } });
    const results = await Promise.allSettled([service.subscribe("owner", "client-a", raw(9001)), service.subscribe("owner", "client-b", raw(9002))]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(store.activeSubscriptions(clock.now()).length, 1);
    store.close();
  });

  it("unsubscribes only the calling client's subscription", async () => {
    const store = new Store(":memory:");
    const clock = new FakeClock();
    const config = ConfigSchema.parse({ simulation: { enabled: true }, events: { allow_insecure_callbacks: true } });
    const service = new SubscriptionService({
      store,
      config,
      clock,
      isAuthorized: (principal) => principal === "owner",
      post: async (_url, body) => ({ ok: true, status: 200, body: JSON.stringify({ challenge: JSON.parse(body).challenge }), retryAfterMs: null }),
    });
    const secret = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
    const raw = { name: "tern.updates", arguments: { types: ["tern.session.failed"] }, delivery: { mode: "webhook", url: "http://127.0.0.1:9003/hook", secret } };
    await service.subscribe("owner", "client-a", raw);
    await service.subscribe("owner", "client-b", raw);
    service.unsubscribe("owner", "client-a", raw);
    assert.equal(store.allSubscriptions().find((sub) => sub.client_id === "client-a")!.status, "unsubscribed");
    assert.equal(store.allSubscriptions().find((sub) => sub.client_id === "client-b")!.status, "active");
    store.close();
  });

  it("migrates a v1 store and expires its old per-type subscriptions", () => {
    const dir = mkdtempSync(join(tmpdir(), "tern-dot-v1-"));
    const path = join(dir, "bridge.db");
    try {
      const legacy = new DatabaseSync(path);
      legacy.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO meta VALUES ('schema_version', '1');
        CREATE TABLE subscriptions (
          id TEXT PRIMARY KEY, principal TEXT NOT NULL, event_name TEXT NOT NULL, arguments TEXT NOT NULL,
          url TEXT NOT NULL, secret TEXT NOT NULL, previous_secret TEXT, previous_secret_until_ms INTEGER,
          created_ms INTEGER NOT NULL, refreshed_ms INTEGER NOT NULL, expires_ms INTEGER, status TEXT NOT NULL,
          status_reason TEXT, last_delivery_ms INTEGER, last_error TEXT, failed_since_ms INTEGER
        );
        INSERT INTO subscriptions VALUES ('sub_old', 'owner', 'tern.session.failed', '{}', 'https://example.test/hook', 'secret', NULL, NULL, 1, 1, NULL, 'active', NULL, NULL, NULL, NULL);
        CREATE TABLE deliveries (
          id INTEGER PRIMARY KEY AUTOINCREMENT, subscription_id TEXT NOT NULL, event_id TEXT NOT NULL, event_name TEXT NOT NULL,
          body TEXT NOT NULL, bytes INTEGER NOT NULL, priority TEXT NOT NULL, session_id TEXT, project_id TEXT, input_request_id TEXT,
          status TEXT NOT NULL, status_reason TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER NOT NULL,
          created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, hold_until_ms INTEGER, last_error TEXT,
          UNIQUE (subscription_id, event_id)
        );
        INSERT INTO deliveries (subscription_id, event_id, event_name, body, bytes, priority, status, next_attempt_ms, created_ms, updated_ms)
          VALUES ('sub_old', 'evt_old', 'tern.session.failed', '{}', 2, 'normal', 'pending', 1, 1, 1);
        CREATE TABLE digest_items (subscription_id TEXT NOT NULL, event_seq INTEGER NOT NULL, added_ms INTEGER NOT NULL, PRIMARY KEY (subscription_id, event_seq));
      `);
      legacy.close();
      const store = new Store(path);
      assert.equal(store.meta("schema_version"), "2");
      assert.equal(store.activeSubscriptions(Date.now()).length, 0);
      assert.deepEqual({ ...store.get<{ status: string; status_reason: string }>("SELECT status, status_reason FROM subscriptions")! }, {
        status: "expired",
        status_reason: "contract_changed",
      });
      assert.equal(store.get<{ status: string }>("SELECT status FROM deliveries")!.status, "canceled");
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

