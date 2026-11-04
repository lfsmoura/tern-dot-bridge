import { MockObserver, type MockSignal } from "../src/adapters/mock.ts";
import { FakeClock } from "../src/clock.ts";
import { type Config, ConfigSchema } from "../src/config.ts";
import { type Core, createCore } from "../src/core.ts";
import type { DomainEvent } from "../src/domain/types.ts";
import { Store } from "../src/store/db.ts";

export type Harness = Core & { clock: FakeClock; events: () => DomainEvent[]; names: () => string[]; drain: () => string[] };

export function harness(overrides: Record<string, unknown> = {}): Harness {
  const config: Config = ConfigSchema.parse({
    projects: { list: [{ root: "/work/app", label: "Example app", preview: false }, { root: "/work/secret", label: "Secret", preview: true }] },
    ...overrides,
  });
  const clock = new FakeClock();
  const core = createCore(config, clock, new Store(":memory:"));
  let cursor = 0;
  const events = () => core.store.eventsAfter(0, 10_000).map((r) => r.event);
  return {
    ...core,
    clock,
    events,
    names: () => events().map((e) => e.event_name),
    /** Event names since the previous drain. */
    drain: () => {
      const rows = core.store.eventsAfter(cursor, 10_000);
      if (rows.length) cursor = rows[rows.length - 1]!.seq;
      return rows.map((r) => r.event.event_name.replace("tern.session.", ""));
    },
  };
}

/** Posts a snapshot then advances the fake clock and observer clocks by `ms`. */
export function step(
  h: Harness,
  obs: MockObserver,
  agents: Parameters<MockObserver["snapshot"]>[0],
  ms = 1000,
  signals: MockSignal[] = [],
  gap: Parameters<MockObserver["snapshot"]>[2] = null,
) {
  const res = h.ingest.ingest(obs.snapshot(agents, signals, gap));
  h.clock.advance(ms);
  obs.tick(ms);
  return res;
}

export { MockObserver };
