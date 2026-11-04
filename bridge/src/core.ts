import { userInfo } from "node:os";
import { ternWindowAdapter } from "./adapters/source.ts";
import type { Clock } from "./clock.ts";
import { type Config, dataPath } from "./config.ts";
import { Outbox } from "./events/outbox.ts";
import { IngestService } from "./ingest/service.ts";
import { ProjectResolver } from "./privacy/projects.ts";
import { Store } from "./store/db.ts";

/** Everything except network listeners and workers; shared by the server, CLI and tests. */
export type Core = {
  config: Config;
  clock: Clock;
  store: Store;
  projects: ProjectResolver;
  outbox: Outbox;
  ingest: IngestService;
};

export function createCore(config: Config, clock: Clock, store?: Store): Core {
  const db = store ?? new Store(dataPath(config, "bridge.db"));
  const projects = new ProjectResolver(config, db.salt, {
    get: (id) => {
      const v = db.meta(`project_kind:${id}`);
      return v === "listed" || v === "unlisted" ? v : null;
    },
    set: (id, kind) => db.setMeta(`project_kind:${id}`, kind),
  });
  const outbox = new Outbox(db, config, projects);
  let usernames: string[] = [];
  try {
    usernames = [userInfo().username];
  } catch {
    usernames = [];
  }
  const ingest = new IngestService({ store: db, config, clock, projects, outbox, adapter: ternWindowAdapter, usernames });
  return { config, clock, store: db, projects, outbox, ingest };
}
