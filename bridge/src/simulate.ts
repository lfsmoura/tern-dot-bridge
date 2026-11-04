import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockObserver } from "./adapters/mock.ts";
import { startBridge } from "./app.ts";
import { ConfigSchema } from "./config.ts";
import { sha256hex } from "./listeners.ts";
import { MockReceiver } from "./mock/receiver.ts";
import { z } from "zod";

// Full pipeline without Tern or a ChatGPT account: mock observer → loopback
// ingestion → reducer/store → MCP Events subscription (with callback
// verification) → signed webhook → mock receiver, plus read tools, a
// non-matching filter, unsubscribe and a restart. Prints a sanitized trail.
// A mock receiver accepting a delivery is NOT evidence that a dot displayed it.

const TOKEN = "sim-local-token-0123456789abcdef";

// Only the reply fields the trail reads; everything else is ignored.
const Reply = z.looseObject({
  result: z
    .looseObject({
      capabilities: z.record(z.string(), z.unknown()).optional(),
      events: z.array(z.looseObject({ name: z.string() })).optional(),
      id: z.string().optional(),
      refreshBefore: z.string().nullable().optional(),
      cursor: z.string().nullable().optional(),
      structuredContent: z
        .looseObject({
          session: z.looseObject({ activity: z.string(), freshness: z.string(), input_request: z.looseObject({ state: z.string() }).nullable() }).optional(),
        })
        .optional(),
    })
    .optional(),
});
const Delivered = z.looseObject({ name: z.string(), data: z.looseObject({ session: z.looseObject({ id: z.string() }) }) });
const INGEST = "sim-ingest-token-0123456789abcdef";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runSimulation(out: (v: unknown) => void) {
  const dir = mkdtempSync(join(tmpdir(), "tern-dot-sim-"));
  const config = ConfigSchema.parse({
    data_dir: dir,
    simulation: { enabled: true },
    events: { allow_insecure_callbacks: true },
    ingest: { port: 0 },
    mcp: { port: 0 },
    local_mcp: { port: 0 },
    projects: { list: [{ root: "/sim/app", label: "Example app" }, { root: "/sim/other", label: "Other project" }] },
  });
  const receiver = await new MockReceiver().start();
  const opts = { ingestToken: () => INGEST, localTokens: () => ({ tokens: [{ id: "sim", principal: "owner", sha256: sha256hex(TOKEN) }] }) };
  let bridge = await startBridge(config, opts);
  type Result = "passed" | "failed" | "not_run";
  const trail: Array<{ stage: string; result: Result; evidence: unknown }> = [];
  const record = (stage: string, result: boolean | "not_run", evidence: unknown) =>
    trail.push({ stage, result: result === "not_run" ? "not_run" : result ? "passed" : "failed", evidence });
  let id = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    id += 1;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      authorization: `Bearer ${TOKEN}`,
    };
    if (method === "tools/call") headers["mcp-name"] = String(params.name);
    const r = await fetch(`http://127.0.0.1:${bridge.ports.local}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }),
    });
    return Reply.parse(await r.json());
  };
  const observer = new MockObserver({ scope: "scope_51a1a7ed" });
  const post = async (agents: Parameters<MockObserver["snapshot"]>[0]) => {
    const r = await fetch(`http://127.0.0.1:${bridge.ports.ingest}/v1/observations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${INGEST}`, "x-tern-dot-observer": "1" },
      body: JSON.stringify(observer.snapshot(agents)),
    });
    return r.json();
  };

  try {
    await post([{ pane: 11, state: "working", cwd: "/sim/app" }, { pane: 12, state: "working", cwd: "/sim/other" }]);
    const session = bridge.core.store.sessions().find((s) => s.pane === "11")!;
    record("1. observed session with canonical id", Boolean(session), { session_id: session.session_id, first_event: "tern.session.discovered" });

    const discover = await rpc("server/discover");
    const catalog = await rpc("events/list");
    record("3a. event catalog discovered", Boolean(discover.result?.capabilities?.events), {
      capabilities: Object.keys(discover.result?.capabilities ?? {}),
      events: catalog.result?.events?.map((e) => e.name),
    });

    const appProject = session.project_id;
    const subParams = { name: "tern.updates", arguments: { types: ["tern.session.input_required"], project_ids: [appProject] }, delivery: { mode: "webhook", url: receiver.url, secret: receiver.secret }, cursor: null };
    const sub = await rpc("events/subscribe", subParams);
    record("3b/4. authorized subscription with verified callback", Boolean(sub.result?.id), { subscription_id: sub.result?.id, refreshBefore: sub.result?.refreshBefore, cursor: sub.result?.cursor });

    await post([{ pane: 11, state: "waiting_input", cwd: "/sim/app" }, { pane: 12, state: "waiting_input", cwd: "/sim/other" }]);
    await sleep(1000);
    await post([{ pane: 11, state: "waiting_input", cwd: "/sim/app" }, { pane: 12, state: "waiting_input", cwd: "/sim/other" }]);
    const stored = bridge.core.store.eventsAfter(0, 100).filter((e) => e.event.event_name === "tern.session.input_required");
    record("2. stored transition and event id", stored.length === 2, stored.map((e) => ({ event_id: e.event.event_id, session_id: e.event.session_id })));

    await bridge.delivery.runOnce();
    const got = receiver.received.map((r) => {
      const body = Delivered.parse(r.body);
      return { webhook_id: r.webhookId, subscription: r.subscriptionId, name: body.name, session: body.data.session.id };
    });
    record("4. signed delivery receipt (mock receiver verified HMAC)", got.length === 1 && got[0]!.session === session.session_id, { deliveries: got, rejected_signatures: receiver.rejected.length });
    record("5. dot received and summarized", "not_run", "Requires a live ChatGPT dot; a mock receiver accepting a delivery is not evidence of display.");

    const tool = await rpc("tools/call", { name: "tern_get_session", arguments: { session_id: session.session_id } });
    const view = tool.result?.structuredContent?.session;
    record("6. read-only tool shows consistent state", view?.activity === "waiting_input" && view?.input_request?.state === "pending", { activity: view?.activity, input_request: view?.input_request?.state, freshness: view?.freshness });

    const other = bridge.core.store.sessions().find((s) => s.pane === "12")!;
    record("7. non-matching filter produced no notification", !got.some((g) => g.session === other.session_id), { filtered_project_session: other.session_id, delivered_for_it: 0 });

    await rpc("events/unsubscribe", { name: subParams.name, arguments: subParams.arguments, delivery: { url: receiver.url } });
    await post([{ pane: 11, state: "working", cwd: "/sim/app" }]);
    await sleep(1000);
    await post([{ pane: 11, state: "waiting_input", cwd: "/sim/app" }]);
    await sleep(1000);
    await post([{ pane: 11, state: "waiting_input", cwd: "/sim/app" }]);
    await bridge.delivery.runOnce();
    record("8. unsubscribe prevents further delivery", receiver.received.length === 1, { deliveries_after_unsubscribe: receiver.received.length - 1 });

    await rpc("events/subscribe", subParams);
    const before = bridge.core.store.eventsAfter(0, 1000).length;
    await bridge.close();
    bridge = await startBridge(config, opts);
    await post([{ pane: 11, state: "waiting_input", cwd: "/sim/app" }]);
    await bridge.delivery.runOnce();
    const after = bridge.core.store.eventsAfter(0, 1000).length;
    const completed = bridge.core.store.eventsAfter(0, 1000).filter((e) => e.event.event_name === "tern.session.completed").length;
    record("9. restart without duplicate logical events or false completion", after === before && completed === 0 && receiver.received.length === 1, {
      events_before_restart: before,
      events_after_restart: after,
      completed_events: completed,
      new_deliveries: receiver.received.length - 1,
    });
  } finally {
    await bridge.close();
    await receiver.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  out({ simulation: "mock observer + mock receiver (no Tern, no ChatGPT)", trail });
  if (trail.some((t) => t.result === "failed")) process.exitCode = 1;
}
