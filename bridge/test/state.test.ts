import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { harness, MockObserver, step } from "./helpers.ts";

const A = 101;
const B = 102;

describe("baseline and starts", () => {
  it("reports pre-existing sessions as discovered, later ones as started", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    assert.deepEqual(h.drain(), ["discovered"]);
    step(h, o, [{ pane: A, state: "working" }, { pane: B, state: "working" }]);
    assert.deepEqual(h.drain(), ["started"]);
  });

  it("a session already waiting at baseline yields one input_required", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "waiting_input" }]);
    step(h, o, [{ pane: A, state: "waiting_input" }]);
    step(h, o, [{ pane: A, state: "waiting_input" }]);
    assert.deepEqual(h.drain(), ["discovered", "input_required"]);
  });
});

describe("activity transitions", () => {
  it("working → waiting → working → idle keeps idle honest", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    h.drain();
    step(h, o, [{ pane: A, state: "waiting_input" }]);
    assert.deepEqual(h.drain(), [], "first waiting sighting is debounced");
    step(h, o, [{ pane: A, state: "waiting_input" }]);
    assert.deepEqual(h.drain(), ["input_required"], "confirmed within two polls");
    step(h, o, [{ pane: A, state: "working" }]);
    assert.deepEqual(h.drain(), ["input_resolved", "state_changed"]);
    step(h, o, [{ pane: A, state: "idle" }]);
    step(h, o, [{ pane: A, state: "idle" }]);
    assert.deepEqual(h.drain(), [], "idle needs idle_debounce_ms");
    step(h, o, [{ pane: A, state: "idle" }]);
    step(h, o, [{ pane: A, state: "idle" }]);
    assert.deepEqual(h.drain(), ["became_idle"]);
    const s = h.store.sessions()[0]!;
    assert.equal(s.activity, "idle");
    assert.equal(s.outcome.status, "unknown", "idle is not completion");
    assert.equal(s.work_generation, 1, "resuming from waiting is the same generation");
  });

  it("an idle blip shorter than the debounce is not reported", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    step(h, o, [{ pane: A, state: "idle" }]);
    step(h, o, [{ pane: A, state: "working" }]);
    h.drain();
    assert.equal(h.store.sessions()[0]!.work_generation, 1);
    assert.ok(!h.names().includes("tern.session.became_idle"));
  });

  it("repeated turns in one pane get new work generations", () => {
    const h = harness({ state: { idle_debounce_ms: 0 } });
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    step(h, o, [{ pane: A, state: "idle" }]);
    step(h, o, [{ pane: A, state: "working" }]);
    step(h, o, [{ pane: A, state: "idle" }]);
    step(h, o, [{ pane: A, state: "working" }]);
    const s = h.store.sessions()[0]!;
    assert.equal(s.work_generation, 3);
    assert.equal(s.outcome.status, "unknown");
    assert.equal(h.store.sessions().length, 1, "same pane, same lifetime");
  });

  it("an unrecognized future state is unknown, not guessed", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    step(h, o, [{ pane: A, state: "compacting" }]);
    const s = h.store.sessions()[0]!;
    assert.equal(s.activity, "unknown");
    assert.equal(s.raw_state, "compacting");
    assert.deepEqual(h.drain(), ["discovered", "state_changed"]);
  });

  it("tolerates null metadata", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working", cwd: null, model: null, command_hash: null }]);
    const s = h.store.sessions()[0]!;
    assert.equal(s.model, null);
    assert.equal(h.projects.byId(s.project_id).label, "Unlisted project");
  });
});

describe("outcomes", () => {
  it("agent_finished done is a turn-scoped completion, without a duplicate idle event", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    h.drain();
    step(h, o, [{ pane: A, state: "idle" }], 1000, [{ pane: A, result: "done", mono_ms: 10 }]);
    assert.deepEqual(h.drain(), ["completed"]);
    const s = h.store.sessions()[0]!;
    assert.equal(s.outcome.status, "successful");
    assert.equal(s.outcome.scope, "turn");
    assert.equal(s.outcome.evidence.kind, "agent_finished_event");
  });

  it("agent_finished failed is a turn failure", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    step(h, o, [{ pane: A, state: "idle" }], 1000, [{ pane: A, result: "failed", mono_ms: 10 }]);
    assert.equal(h.names().at(-1), "tern.session.failed");
    assert.equal(h.store.sessions()[0]!.outcome.scope, "turn");
  });

  it("a second turn result in one batch counts an unobserved turn", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    step(h, o, [{ pane: A, state: "idle" }], 1000, [
      { pane: A, result: "done", mono_ms: 1 },
      { pane: A, result: "done", mono_ms: 2 },
    ]);
    const ev = h.events().filter((e) => e.event_name === "tern.session.completed");
    assert.equal(ev.length, 2);
    assert.equal(ev[1]!.detail.unobserved_turn_start, true);
    assert.notEqual(ev[0]!.work_generation, ev[1]!.work_generation);
  });

  it("exit without evidence has unknown outcome; non-zero exit is a process failure; 130 is canceled", () => {
    for (const [status, name, outcome] of [
      [null, "tern.session.exited", "unknown"],
      [0, "tern.session.exited", "unknown"],
      [1, "tern.session.failed", "failed"],
      [130, "tern.session.exited", "canceled"],
    ] as const) {
      const h = harness();
      const o = new MockObserver();
      step(h, o, [{ pane: A, state: "working" }]);
      step(h, o, [{ pane: A, state: "exited", exit_status: status }]);
      assert.equal(h.names().at(-1), name, `exit ${status}`);
      const s = h.store.sessions()[0]!;
      assert.equal(s.outcome.status, outcome);
      assert.equal(s.outcome.scope, "process");
    }
  });

  it("an assistant's textual claim of success is not completion", () => {
    const h = harness({ state: { idle_debounce_ms: 0 } });
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working", cwd: "/work/secret" }]);
    step(h, o, [{ pane: A, state: "idle", cwd: "/work/secret", last_message: "All done! Task completed successfully." }]);
    assert.ok(!h.names().includes("tern.session.completed"));
    assert.equal(h.store.sessions()[0]!.outcome.status, "unknown");
  });

  it("a disappearing pane is lost, never successful", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    step(h, o, []);
    const s = h.store.sessions()[0]!;
    assert.equal(s.ended, true);
    assert.equal(s.freshness, "observation_lost");
    assert.equal(s.outcome.status, "unknown");
    assert.equal(h.events().at(-1)!.detail.lost_reason, "disappeared");
  });

  it("a closed signal is removal", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "idle" }]);
    step(h, o, [], 1000, [{ pane: A, result: "closed", mono_ms: 1 }]);
    assert.equal(h.events().at(-1)!.detail.lost_reason, "removed");
    assert.equal(h.store.sessions()[0]!.outcome.status, "unknown");
  });
});

describe("identity", () => {
  it("two distinct sessions that look alike stay distinct", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [
      { pane: A, state: "working", model: "m", cwd: "/work/app" },
      { pane: B, state: "working", model: "m", cwd: "/work/app" },
    ]);
    const ids = new Set(h.store.sessions().map((s) => s.session_id));
    assert.equal(ids.size, 2);
  });

  it("pane reuse after disappearance is a new lifetime", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    step(h, o, []);
    step(h, o, [{ pane: A, state: "working" }]);
    const all = h.store.sessions();
    assert.equal(all.length, 2);
    assert.notEqual(all[0]!.session_id, all[1]!.session_id);
    assert.deepEqual(all.map((s) => s.lifetime).sort(), [1, 2]);
  });

  it("a different program in the same pane, or an exited agent running again, is a new lifetime", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working", command_hash: "aaaaaaaa" }]);
    step(h, o, [{ pane: A, state: "working", command_hash: "bbbbbbbb" }]);
    assert.equal(h.store.sessions().length, 2);
    step(h, o, [{ pane: A, state: "exited", command_hash: "bbbbbbbb" }]);
    step(h, o, [{ pane: A, state: "working", command_hash: "bbbbbbbb" }]);
    assert.equal(h.store.sessions().length, 3);
  });
});

describe("multi-window leases and ordering", () => {
  it("a second observer is standby while the lease is held, and its data is ignored", () => {
    const h = harness();
    const w1 = new MockObserver();
    const w2 = new MockObserver();
    assert.equal(h.ingest.ingest(w1.snapshot([{ pane: A, state: "working" }])).role, "leader");
    const r2 = h.ingest.ingest(w2.snapshot([{ pane: A, state: "idle" }, { pane: B, state: "working" }]));
    assert.equal(r2.role, "standby");
    assert.equal(r2.accepted, false);
    assert.equal(h.store.sessions().length, 1);
  });

  it("leader failover reconciles without duplicate discovery and marks continuity uncertain", () => {
    const h = harness();
    const w1 = new MockObserver();
    const w2 = new MockObserver();
    step(h, w1, [{ pane: A, state: "working" }]);
    h.drain();
    h.clock.advance(6000); // w1 closed: its 5 s lease expires
    const r = h.ingest.ingest(w2.snapshot([{ pane: A, state: "working" }]));
    assert.equal(r.role, "leader");
    assert.deepEqual(h.drain(), []);
    assert.equal(h.store.sessions()[0]!.continuity, "uncertain");
    // the old leader coming back late cannot overwrite the new one
    const late = h.ingest.ingest(w1.snapshot([{ pane: A, state: "idle" }]));
    assert.equal(late.role, "standby");
    assert.equal(h.store.sessions()[0]!.activity, "running");
  });

  it("duplicate ingress is idempotent and stale sequences are ignored", () => {
    const h = harness();
    const o = new MockObserver();
    const first = o.snapshot([{ pane: A, state: "working" }]);
    h.ingest.ingest(first);
    const n = h.events().length;
    const again = h.ingest.ingest(first);
    assert.equal(again.duplicate, true);
    assert.equal(h.events().length, n);
    const s2 = o.snapshot([{ pane: A, state: "working" }]);
    const s3 = o.snapshot([{ pane: A, state: "exited" }]);
    h.ingest.ingest(s3);
    h.ingest.ingest(s2); // reversed order: older seq must not win
    assert.equal(h.store.sessions()[0]!.activity, "exited");
  });

  it("a wall-clock jump does not affect ordering and is counted", () => {
    const h = harness();
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    o.tick(0, -3_600_000);
    step(h, o, [{ pane: A, state: "working" }]);
    const meta = JSON.parse(h.store.scope(o.scope)!.observer!);
    assert.equal(meta.clock_jumps, 1);
    assert.equal(h.store.sessions()[0]!.activity, "running");
  });
});

describe("staleness and reconnection", () => {
  it("silence marks sessions stale; the next snapshot restores and flags delayed changes", () => {
    const h = harness({ state: { idle_debounce_ms: 0 } });
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working" }]);
    h.drain();
    h.clock.advance(60_000); // Mac asleep / Tern closed
    o.tick(60_000);
    assert.deepEqual(h.ingest.sweep(), [o.scope]);
    assert.equal(h.store.sessions()[0]!.freshness, "stale");
    assert.equal(h.store.sessions()[0]!.activity, "running", "last-known state preserved");
    step(h, o, [{ pane: A, state: "idle" }]);
    const ev = h.events().slice(-2);
    assert.deepEqual(ev.map((e) => e.event_name), ["tern.session.observation_restored", "tern.session.became_idle"]);
    assert.ok(ev.every((e) => e.after_gap));
  });

  it("a request resolved while unobserved is reported resolved, not still pending", () => {
    const h = harness({ state: { input_debounce_ms: 0 } });
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "waiting_input" }]);
    h.clock.advance(120_000);
    o.tick(120_000);
    step(h, o, [{ pane: A, state: "working" }]);
    const s = h.store.sessions()[0]!;
    assert.equal(s.input_request!.state, "resolved");
    assert.ok(h.names().includes("tern.session.input_resolved"));
  });
});

describe("input requests", () => {
  it("does not repeat an unresolved request; a materially changed one is a new request", () => {
    const h = harness({ state: { input_debounce_ms: 0 } });
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working", cwd: "/work/secret" }]);
    step(h, o, [{ pane: A, state: "waiting_input", cwd: "/work/secret", last_message: "Should I delete build/?" }]);
    step(h, o, [{ pane: A, state: "waiting_input", cwd: "/work/secret", last_message: "Should I delete build/?" }]);
    const req1 = h.store.sessions()[0]!.input_request!;
    assert.equal(h.names().filter((n) => n === "tern.session.input_required").length, 1);
    assert.equal(req1.kind, "confirmation");
    assert.equal(req1.kind_evidence.confidence, "inferred");
    assert.equal(req1.evidence.confidence, "explicit");
    step(h, o, [{ pane: A, state: "waiting_input", cwd: "/work/secret", last_message: "Allow running `rm -rf dist`?" }]);
    const req2 = h.store.sessions()[0]!.input_request!;
    assert.notEqual(req2.id, req1.id);
    assert.equal(req2.kind, "permission");
    assert.equal(h.events().at(-1)!.detail.update, "changed");
  });

  it("metadata-only projects store no preview and classify nothing", () => {
    const h = harness({ state: { input_debounce_ms: 0 } });
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "waiting_input", cwd: "/work/app", last_message: "Deploy to production?" }]);
    const r = h.store.sessions()[0]!.input_request!;
    assert.equal(r.preview, null);
    assert.equal(r.kind, "unknown");
  });

  it("stores only a redacted, bounded preview for opted-in projects", () => {
    const h = harness({ state: { input_debounce_ms: 0 } });
    const o = new MockObserver();
    const secret = "ghp_" + "a".repeat(36);
    step(h, o, [{ pane: A, state: "waiting_input", cwd: "/work/secret", last_message: `token ${secret}\n` + "x".repeat(2000) + "\nProceed?" }]);
    const r = h.store.sessions()[0]!.input_request!;
    assert.ok(r.preview);
    assert.ok(!r.preview!.includes(secret));
    assert.ok(Array.from(r.preview!).length <= 500);
  });
});

describe("configuration scope", () => {
  it("excluded projects are never stored", () => {
    const h = harness({ projects: { unlisted: "exclude", list: [{ root: "/work/app", label: "App" }] } });
    const o = new MockObserver();
    step(h, o, [{ pane: A, state: "working", cwd: "/elsewhere" }, { pane: B, state: "working", cwd: "/work/app" }]);
    assert.equal(h.store.sessions().length, 1);
  });
});
