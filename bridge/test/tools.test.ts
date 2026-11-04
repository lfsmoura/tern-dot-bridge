import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getInputRequest, listEvents, listSessions } from "../src/mcp/tools.ts";
import { runRetention } from "../src/retention.ts";
import { harness, MockObserver, step } from "./helpers.ts";

describe("tern_list_sessions", () => {
  it("paginates with an opaque cursor and reports stale last-known state honestly", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, Array.from({ length: 5 }, (_, i) => ({ pane: i + 1, state: "working" })));
    const p1 = listSessions(h, { limit: 2 });
    assert.equal(p1.sessions.length, 2);
    assert.ok(p1.next_cursor);
    const p2 = listSessions(h, { limit: 2, cursor: p1.next_cursor! });
    assert.notEqual(p2.sessions[0]!.session_id, p1.sessions[0]!.session_id);
    assert.throws(() => listSessions(h, { cursor: `${p1.next_cursor}x` }), /invalid_cursor/);
    h.clock.advance(60_000);
    const stale = listSessions(h, {});
    assert.equal(stale.sessions[0]!.freshness, "stale");
    assert.equal(stale.sessions[0]!.status_kind, "last_known");
    assert.equal(stale.sessions[0]!.activity, "running");
  });

  it("filters to sessions that need input", () => {
    const h = harness({ state: { input_debounce_ms: 0 } });
    const o = new MockObserver();
    step(h, o, [{ pane: 1, state: "working" }, { pane: 2, state: "waiting_input" }]);
    const r = listSessions(h, { needs_input: true });
    assert.equal(r.sessions.length, 1);
    assert.equal(r.sessions[0]!.input_request!.state, "pending");
    assert.equal(getInputRequest(h, { session_id: r.sessions[0]!.session_id }).available, true);
  });
});

describe("tern_list_events and retention", () => {
  it("pages history and reports a gap when the cursor predates retained history", () => {
    const h = harness({ state: { idle_debounce_ms: 0 } });
    const o = new MockObserver();
    for (let i = 0; i < 6; i++) step(h, o, [{ pane: 1, state: i % 2 ? "idle" : "working" }]);
    const first = listEvents(h, { limit: 2 });
    assert.equal(first.events.length, 2);
    assert.equal(first.has_more, true);
    const rest = listEvents(h, { cursor: first.next_cursor! });
    assert.ok(rest.events.length >= 4);
    assert.equal(rest.retention.history_gap_before_cursor, false);

    h.clock.advance(8 * 86_400_000);
    step(h, o, [{ pane: 1, state: "working" }]);
    const removed = runRetention(h.store, h.config, h.clock);
    assert.ok(removed.events > 0);
    const after = listEvents(h, { cursor: first.next_cursor! });
    assert.equal(after.retention.history_gap_before_cursor, true, "missing history is reported, not hidden");
    assert.match(after.completeness, /may be missing/);
  });

  it("retention never deletes an event still pending delivery", () => {
    const h = harness({ state: { input_debounce_ms: 0 } });
    const o = new MockObserver();
    step(h, o, [{ pane: 1, state: "waiting_input" }]);
    const ev = h.store.eventsAfter(0, 10).find((e) => e.event.event_name === "tern.session.input_required")!;
    h.store.enqueue({ subscription_id: "sub_x", event_id: ev.event.event_id, event_name: "tern.session.input_required", body: "{}", bytes: 2, priority: "high", session_id: null, project_id: null, input_request_id: null, next_attempt_ms: 0, created_ms: h.clock.now() });
    h.clock.advance(30 * 86_400_000);
    runRetention(h.store, h.config, h.clock);
    assert.ok(h.store.eventBySeq(ev.seq), "kept while pending");
    assert.equal(h.store.pendingStats().count, 1);
  });

  it("retention keeps events claimed by a pending digest", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: 1, state: "working" }]);
    const ev = h.store.eventsAfter(0, 10)[0]!;
    const deliveryId = h.store.enqueue({
      subscription_id: "sub_x",
      event_id: "evt_digest",
      event_name: "tern.session.activity_digest",
      body: "{}",
      bytes: 2,
      priority: "low",
      session_id: null,
      project_id: null,
      input_request_id: null,
      next_attempt_ms: 0,
      created_ms: h.clock.now(),
    })!;
    h.store.run("INSERT INTO digest_claims (delivery_id, event_seq) VALUES (?, ?)", deliveryId, ev.seq);
    h.clock.advance(30 * 86_400_000);
    runRetention(h.store, h.config, h.clock);
    assert.ok(h.store.eventBySeq(ev.seq), "kept while claimed by a pending digest");
  });
});

describe("load", () => {
  it("ingests a 200-agent snapshot quickly and stays bounded", () => {
    const h = harness();
    const o = new MockObserver();
    const agents = Array.from({ length: 200 }, (_, i) => ({ pane: i + 1, state: i % 3 === 0 ? "waiting_input" : "working", cwd: i % 2 ? "/work/app" : "/elsewhere" }));
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) step(h, o, agents.map((a) => ({ ...a, state: (i + a.pane) % 7 === 0 ? "idle" : a.state })));
    const perSnapshot = (performance.now() - t0) / 50;
    assert.ok(perSnapshot < 100, `ingest took ${perSnapshot.toFixed(1)} ms per 200-agent snapshot`);
    console.log(`ingest: ${perSnapshot.toFixed(2)} ms per 200-agent snapshot (in-memory SQLite)`);
  });
});
