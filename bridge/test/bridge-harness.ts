import { MockObserver } from "../src/adapters/mock.ts";
import { type Bridge, startBridge } from "../src/app.ts";
import { FakeClock } from "../src/clock.ts";
import { ConfigSchema } from "../src/config.ts";
import { sha256hex } from "../src/listeners.ts";
import { MockReceiver } from "../src/mock/receiver.ts";
import { Store } from "../src/store/db.ts";
import type { EventType } from "../src/events/catalog.ts";

export const INGEST_TOKEN = "ingest-test-token-0123456789abcdef";
export const OWNER_TOKEN = "owner-local-token-0123456789abcdef";
export const INTRUDER_TOKEN = "intruder-local-token-0123456789abcd";

export type RpcResult = { status: number; json: unknown };

/** Reads a dotted path ("result.tools.0.name") from parsed JSON; undefined when absent. */
export function at(value: unknown, path: string): unknown {
  let cur: unknown = value;
  for (const key of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}
export type TestBridge = Bridge & { clock: FakeClock; receiver: MockReceiver; store: Store; rpc: (method: string, params?: Record<string, unknown>, token?: string) => Promise<RpcResult> };

let rpcId = 0;

export async function rpc(port: number, token: string, method: string, params: Record<string, unknown> = {}): Promise<RpcResult> {
  rpcId += 1;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    authorization: `Bearer ${token}`,
  };
  if (method === "tools/call") headers["mcp-name"] = String(params.name);
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId,
      method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

export async function testBridge(overrides: Record<string, unknown> = {}, store?: Store, clock = new FakeClock(), shared?: MockReceiver): Promise<TestBridge> {
  const config = ConfigSchema.parse({
    simulation: { enabled: true },
    events: { allow_insecure_callbacks: true, digest_window_ms: 60_000, ...((overrides.events as object) ?? {}) },
    ingest: { port: 0 },
    mcp: { port: 0 },
    local_mcp: { port: 0 },
    projects: { list: [{ root: "/work/app", label: "Example app" }, { root: "/work/other", label: "Other" }, { root: "/work/secret", label: "Secret", preview: true }] },
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== "events")),
  });
  const db = store ?? new Store(":memory:");
  const receiver = shared ?? (await new MockReceiver(clock).start());
  const bridge = await startBridge(config, {
    clock,
    store: db,
    workers: false,
    ingestToken: () => INGEST_TOKEN,
    localTokens: () => ({
      tokens: [
        { id: "owner", principal: "owner", sha256: sha256hex(OWNER_TOKEN) },
        { id: "intruder", principal: "intruder", sha256: sha256hex(INTRUDER_TOKEN) },
      ],
    }),
  });
  const close = bridge.close;
  return Object.assign(bridge, {
    clock,
    receiver,
    store: db,
    rpc: (method: string, params: Record<string, unknown> = {}, token = OWNER_TOKEN) => rpc(bridge.ports.local!, token, method, params),
    async close() {
      await close();
      if (!shared) await receiver.stop();
    },
  }) as TestBridge;
}

export async function observe(b: TestBridge, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${b.ports.ingest}/v1/observations`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${INGEST_TOKEN}`, "x-tern-dot-observer": "1" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

export function subscribeParams(
  b: TestBridge,
  types: EventType[] = ["tern.session.input_required"],
  args: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  return { name: "tern.updates", arguments: { types, ...args }, delivery: { mode: "webhook", url: b.receiver.url, secret: b.receiver.secret }, cursor: null, ...extra };
}

export { MockObserver };
export type { MockSignal } from "../src/adapters/mock.ts";
