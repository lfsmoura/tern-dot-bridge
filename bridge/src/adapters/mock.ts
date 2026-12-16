import { randomBytes } from "node:crypto";
import type { ObservationBody } from "../ingest/schema.ts";

// Mock source: speaks the exact observer wire contract so the whole bridge can
// run without Tern. Used by tests, `tern-dot-bridge simulate`, and the e2e script.

export type MockAgent = {
  pane: number;
  state: string;
  program?: ObservationBody["agents"][number]["program"];
  command_hash?: string | null;
  model?: string | null;
  cwd?: string | null;
  delivery_error?: boolean;
  last_message?: string | null;
  last_message_hash?: string | null;
  exit_status?: number | null;
  repo_name?: string | null;
  git_branch?: string | null;
};

export type MockSignal = Omit<ObservationBody["signals"][number], "id"> & { id?: number };

/** FNV-1a 32-bit, matching the observer's hash (tern-plugin/lib). */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (const byte of Buffer.from(text.slice(0, 4096), "utf8")) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export class MockObserver {
  readonly instance: string;
  readonly scope: string;
  seq = 0;
  signalId = 0;
  mono = 0;
  wall: number;

  constructor(o: { instance?: string; scope?: string; wall?: number } = {}) {
    this.instance = o.instance ?? `obs_${randomBytes(8).toString("hex")}`;
    this.scope = o.scope ?? "scope_0000aaaa";
    this.wall = o.wall ?? Date.parse("2026-10-23T18:00:00Z");
  }

  /** Advances both observer clocks; pass `wallJump` to simulate a wall-clock jump. */
  tick(ms: number, wallJump = 0) {
    this.mono += ms;
    this.wall += ms + wallJump;
  }

  /** Captures one stable signal that can be reused verbatim to simulate a retried post. */
  signal(signal: Omit<ObservationBody["signals"][number], "id">): ObservationBody["signals"][number] {
    this.signalId += 1;
    return { id: this.signalId, ...signal };
  }

  snapshot(agents: MockAgent[], signals: MockSignal[] = [], gap: ObservationBody["gap"] = null): ObservationBody {
    this.seq += 1;
    return {
      schema_version: 2,
      adapter: "tern-window-agents@1",
      observer: { instance: this.instance, plugin_version: "0.1.0-mock", os: "macos" },
      scope: { key: this.scope },
      seq: this.seq,
      kind: "snapshot",
      wall_ms: this.wall,
      mono_ms: this.mono,
      capabilities: { agents_list: true, agent_finished: true, transcript: false, exit_status: true },
      agents: agents.map((a) => {
        const waiting = a.state === "waiting_input";
        const msg = a.last_message ?? null;
        return {
          pane: a.pane,
          state: a.state,
          program: a.program ?? "omp",
          command_hash: a.command_hash === undefined ? fnv1a("shell") : a.command_hash,
          model: a.model ?? null,
          cwd: a.cwd === undefined ? "/work/app" : a.cwd,
          delivery_error: a.delivery_error ?? false,
          last_message_hash: waiting ? (a.last_message_hash ?? (msg ? fnv1a(msg) : null)) : null,
          last_message: waiting ? msg : null,
          exit_status: a.exit_status ?? null,
          repo_name: a.repo_name ?? null,
          git_branch: a.git_branch ?? null,
        };
      }),
      signals: signals.map((signal) => {
        if (signal.id !== undefined) {
          this.signalId = Math.max(this.signalId, signal.id);
          return { ...signal, id: signal.id };
        }
        return this.signal(signal);
      }),
      gap,
      timing: { poll_ms: 0.4, max_poll_ms: 1.2 },
    };
  }

  heartbeat(): ObservationBody {
    const s = this.snapshot([]);
    return { ...s, kind: "heartbeat" };
  }
}
