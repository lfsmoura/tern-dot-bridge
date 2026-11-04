import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Clock, systemClock } from "./clock.ts";
import { type Config, dataPath } from "./config.ts";
import { type Core, createCore } from "./core.ts";
import { DeliveryWorker } from "./events/delivery.ts";
import { type Poster, SubscriptionService } from "./events/subscriptions.ts";
import { type Resolver, safeRequest } from "./events/webhook-client.ts";
import { checkHealth } from "./health.ts";
import { ingestListener, type LocalTokens, localListener, parseLocalTokens, publicListener } from "./listeners.ts";
import { MetaLog } from "./log.ts";
import { createMcpEndpoint } from "./mcp/server.ts";
import { OAuthServer } from "./oauth/server.ts";
import { runRetention } from "./retention.ts";
import type { Store } from "./store/db.ts";

export type Bridge = {
  core: Core;
  subscriptions: SubscriptionService;
  delivery: DeliveryWorker;
  oauth: OAuthServer;
  ports: { ingest: number; mcp: number; local: number | null };
  close(): Promise<void>;
};

export type BridgeOptions = {
  clock?: Clock;
  store?: Store;
  /** Test seams: replace outbound HTTP, DNS, or secret files. */
  post?: Poster;
  resolver?: Resolver;
  ingestToken?: () => string | null;
  localTokens?: () => LocalTokens;
  /** Start background loops (delivery, sweep, retention). Tests drive them manually. */
  workers?: boolean;
};

function readSecretFile(path: string): string | null {
  if (!existsSync(path)) return null;
  const v = readFileSync(path, "utf8").trim();
  return v.length >= 16 ? v : null;
}

async function listen(server: Server, host: string, port: number): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  server.once("error", reject);
  server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
  return promise;
}

export async function startBridge(config: Config, opts: BridgeOptions = {}): Promise<Bridge> {
  const clock = opts.clock ?? systemClock;
  const core = createCore(config, clock, opts.store);
  const log = new MetaLog(opts.store ? null : dataPath(config, config.logs.file), config.logs.max_bytes, config.logs.keep);
  const clientOpts = { timeoutMs: config.delivery.timeout_ms, allowInsecure: config.events.allow_insecure_callbacks, resolver: opts.resolver };
  const post: Poster = opts.post ?? ((url, body, headers, timeoutMs) => safeRequest("POST", url, body, headers, { ...clientOpts, timeoutMs: timeoutMs ?? clientOpts.timeoutMs }));
  const owner = config.mcp.owner_principal;
  // Single-owner installation: only the configured owner principal may read or subscribe.
  // Revoked OAuth grants fail token verification; revoked subscriptions stop at reconciliation.
  const isAuthorized = (principal: string) => principal === owner;

  const subscriptions = new SubscriptionService({ store: core.store, config, clock, post, isAuthorized });
  const oauth = new OAuthServer({
    store: core.store,
    config,
    clock,
    // CIMD fetch: same SSRF-safe client (public addresses only, no redirects), https only, 64 KiB cap.
    fetchClientMetadata: async (url) => {
      const r = await safeRequest("GET", url, "", { accept: "application/json" }, { ...clientOpts, allowInsecure: false });
      if (!r.ok) throw new Error(`client metadata fetch failed: ${r.category}`);
      return JSON.parse(r.body);
    },
    onRevoked: (principal) => {
      subscriptions.revokePrincipal(principal, "oauth_access_revoked");
      log.write("oauth_revoked");
    },
  });
  const delivery = new DeliveryWorker({ store: core.store, config, clock, projects: core.projects, outbox: core.outbox, subscriptions, post, isAuthorized });
  const mcp = createMcpEndpoint(core, subscriptions);

  const ingestToken = opts.ingestToken ?? (() => readSecretFile(dataPath(config, config.ingest.token_file)));
  const localTokens =
    opts.localTokens ??
    (() => {
      const p = dataPath(config, config.local_mcp.tokens_file);
      return existsSync(p) ? parseLocalTokens(readFileSync(p, "utf8")) : { tokens: [] };
    });

  const servers: Server[] = [];
  const ingestServer = ingestListener(core, ingestToken, (path) => log.write("ingest_rejected", { field: path }));
  const publicServer = publicListener(core, mcp, config.oauth.enabled ? oauth : null);
  servers.push(ingestServer, publicServer);
  const ports = {
    ingest: await listen(ingestServer, config.ingest.host, config.ingest.port),
    mcp: await listen(publicServer, config.mcp.host, config.mcp.port),
    local: null as number | null,
  };
  if (config.local_mcp.enabled) {
    const localServer = localListener(core, mcp, localTokens);
    servers.push(localServer);
    ports.local = await listen(localServer, config.local_mcp.host, config.local_mcp.port);
  }

  const timers: NodeJS.Timeout[] = [];
  if (opts.workers !== false) {
    delivery.start();
    timers.push(
      setInterval(() => {
        try {
          const stale = core.ingest.sweep();
          if (stale.length) log.write("observer_stale", { scopes: stale.length });
          const h = checkHealth(core);
          if (h) log.write("health_changed", { status: String(h.detail.status) });
        } catch {
          log.write("sweep_failed");
        }
      }, config.state.sweep_interval_ms),
      setInterval(() => {
        try {
          const r = runRetention(core.store, config, clock);
          log.write("retention", r);
        } catch {
          log.write("retention_failed");
        }
      }, 3_600_000),
    );
  }
  log.write("bridge_started", { ingest_port: ports.ingest, mcp_port: ports.mcp, oauth: config.oauth.enabled, export: config.export_enabled });

  return {
    core,
    subscriptions,
    delivery,
    oauth,
    ports,
    async close() {
      delivery.stop();
      for (const t of timers) clearInterval(t);
      const closed = servers.map((s) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        s.close(() => resolve());
        s.closeAllConnections();
        return promise;
      });
      await Promise.all(closed);
      log.write("bridge_stopped");
      if (!opts.store) core.store.close();
    },
  };
}
