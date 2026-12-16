import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { at, observe, type TestBridge, testBridge } from "./bridge-harness.ts";
import { harness, MockObserver, step } from "./helpers.ts";

describe("session reports", () => {
  it("names an unlisted directory and stores a redacted turn excerpt", () => {
    const h = harness({ state: { idle_debounce_ms: 0 } });
    const o = new MockObserver();
    const secret = "ghp_" + "a".repeat(36);
    const res = step(h, o, [{ pane: 1, state: "working", cwd: "/repos/tern-dot", repo_name: "tern-dot", git_branch: "feature/reports" }]);
    assert.equal(res.policy.reports, "all");
    assert.ok(res.policy.deny_roots.includes("/work/app"));
    assert.ok(!res.policy.deny_roots.includes("/work/secret"));
    step(
      h,
      o,
      [{ pane: 1, state: "idle", cwd: "/repos/tern-dot", repo_name: "tern-dot", git_branch: "feature/reports" }],
      1000,
      [
        {
          pane: 1,
          result: "done",
          mono_ms: 10,
          turn: {
            prompt: `use ${secret} in /Users/leo/repos/tern-dot`,
            assistant: "Edited the bridge.",
            files: ["/Users/leo/repos/tern-dot/bridge/src/health.ts", "README.md"],
            commands: ["npm test"],
            source: "transcript",
          },
        },
      ],
    );
    const s = h.store.sessions()[0]!;
    assert.equal(s.directory_name, "tern-dot");
    assert.equal(s.repo_name, "tern-dot");
    assert.equal(s.git_branch, "feature/reports");
    assert.equal(h.projects.byId(s.project_id).label, "tern-dot");
    assert.ok(s.last_turn);
    assert.equal(s.last_turn!.source, "transcript");
    assert.equal(s.last_turn!.assistant, "Edited the bridge.");
    assert.ok(!s.last_turn!.prompt!.includes(secret));
    assert.ok(!s.last_turn!.prompt!.includes("/Users/"));
    assert.deepEqual(s.last_turn!.files, ["health.ts", "README.md"]);
    assert.deepEqual(s.last_turn!.commands, ["npm test"]);
    assert.ok(!JSON.stringify(s.last_turn).includes("/Users/"));
  });

  it("keeps an explicit preview:false root metadata-only, and reports:off restores anonymous labels", () => {
    const quiet = harness({ state: { input_debounce_ms: 0 } });
    const o = new MockObserver();
    step(quiet, o, [{ pane: 1, state: "waiting_input", cwd: "/work/app", last_message: "Ship the secret plan?" }]);
    assert.equal(quiet.store.sessions()[0]!.input_request!.preview, null);
    assert.equal(quiet.projects.byId(quiet.store.sessions()[0]!.project_id).label, "Example app");

    const off = harness({ projects: { reports: "off" } });
    const o2 = new MockObserver();
    step(off, o2, [{ pane: 1, state: "working", cwd: "/repos/tern-dot", repo_name: "tern-dot", git_branch: "main" }]);
    step(off, o2, [{ pane: 1, state: "idle", cwd: "/repos/tern-dot" }], 1000, [
      {
        pane: 1,
        result: "done",
        mono_ms: 2,
        turn: { prompt: "secret prompt", assistant: "secret answer", files: ["a.ts"], commands: ["rm -rf /"], source: "transcript" },
      },
    ]);
    const s = off.store.sessions()[0]!;
    assert.equal(off.projects.byId(s.project_id).label, "Unlisted project");
    assert.equal(s.directory_name, null);
    assert.equal(s.last_turn, null);
    assert.ok(!JSON.stringify(off.events()).includes("secret prompt"));
  });
});

describe("session report tools", () => {
  const opened: TestBridge[] = [];
  after(async () => {
    for (const b of opened) await b.close().catch(() => {});
  });

  it("tern_get_session returns project identity, the question and the turn excerpt", async () => {
    const b = await testBridge({ state: { input_debounce_ms: 0, idle_debounce_ms: 0 } });
    opened.push(b);
    const o = new MockObserver();
    await observe(b, o.snapshot([{ pane: 3, state: "working", cwd: "/repos/tern-dot", repo_name: "tern-dot", git_branch: "main" }]));
    await observe(b, o.snapshot([{ pane: 3, state: "waiting_input", cwd: "/repos/tern-dot", repo_name: "tern-dot", git_branch: "main", last_message: "Shall I proceed?" }]));
    await observe(
      b,
      o.snapshot([{ pane: 3, state: "idle", cwd: "/repos/tern-dot", repo_name: "tern-dot", git_branch: "main" }], [
        {
          pane: 3,
          result: "done",
          mono_ms: 20,
          turn: {
            prompt: "Describe the turn",
            assistant: "Added directory, branch and a short excerpt.",
            files: ["bridge/src/mcp/tools.ts"],
            commands: ["npm test"],
            source: "transcript",
          },
        },
      ]),
    );
    const list = await b.rpc("tools/call", { name: "tern_list_sessions", arguments: {} });
    const sid = String(at(list.json, "result.structuredContent.sessions.0.session_id"));
    const got = await b.rpc("tools/call", { name: "tern_get_session", arguments: { session_id: sid } });
    const session = at(got.json, "result.structuredContent.session") as Record<string, unknown>;
    assert.equal(at(session, "project.label"), "tern-dot");
    assert.equal(at(session, "project.directory_name"), "tern-dot");
    assert.equal(at(session, "project.repo_name"), "tern-dot");
    assert.equal(at(session, "project.branch"), "main");
    assert.equal(at(session, "last_turn.assistant"), "Added directory, branch and a short excerpt.");
    assert.equal(at(session, "last_turn.prompt"), "Describe the turn");
    assert.deepEqual(at(session, "last_turn.files"), ["bridge/src/mcp/tools.ts"]);
    assert.deepEqual(at(session, "last_turn.commands"), ["npm test"]);
    const input = await b.rpc("tools/call", { name: "tern_get_input_request", arguments: { session_id: sid } });
    // The turn finished, so the question is no longer pending. It was captured on the way through.
    assert.equal(at(input.json, "result.structuredContent.request.state"), "resolved");
    assert.equal(at(input.json, "result.structuredContent.request.question"), "Shall I proceed?");
    const blob = JSON.stringify(got.json);
    assert.ok(!blob.includes("/repos"));
    assert.ok(!blob.includes("\"pane\""));
  });
});
