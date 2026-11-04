// Starts, stops and reports the two local services the dot needs: the bridge
// (`bridge/src/cli.ts start`) and the Cloudflare tunnel connector (`cloudflared`).
// Run by the tern-dot-status Tern plugin; usable by hand:
//   node --disable-warning=ExperimentalWarning services/supervisor.ts up|down|status
//
// Services run detached, so they outlive a plugin reload or a closed window;
// `down` stops only processes this supervisor started (pid + command check).
// A lock file keeps two Tern windows from starting duplicates.

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { systemClock } from "../bridge/src/clock.ts";
import { dataPath, loadConfig } from "../bridge/src/config.ts";
import { createCore } from "../bridge/src/core.ts";
import { healthReport } from "../bridge/src/health.ts";

const ROOT = resolve(import.meta.dirname, "..");
const CONFIG = join(homedir(), "Library/Application Support/tern-dot-bridge/config.jsonc");
const cfg = loadConfig(existsSync(CONFIG) ? CONFIG : null);
const RUN = dataPath(cfg, "run");
const STATE = join(RUN, "services.json");
const LOCK = join(RUN, "supervisor.lock");
const TUNNEL_TOKEN = dataPath(cfg, "secrets/cloudflared.token");
const METRICS = "127.0.0.1:20241";
const CLOUDFLARED = ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared"].find(existsSync) ?? null;

type Proc = { pid: number; started_ms: number };
type State = { bridge?: Proc; tunnel?: Proc };

const readState = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {});
const writeState = (s: State) => writeFileSync(STATE, JSON.stringify(s), { mode: 0o600 });

/** Our process, still alive: the pid exists and its command line is the one we started. */
function ours(p: Proc | undefined, marker: string): boolean {
  if (!p) return false;
  try {
    process.kill(p.pid, 0);
  } catch {
    return false;
  }
  const cmd = spawnSync("/bin/ps", ["-o", "command=", "-p", String(p.pid)], { encoding: "utf8" }).stdout;
  return cmd.includes(marker);
}

async function portOpen(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const s = connect({ host: "127.0.0.1", port, timeout: 500 });
  s.once("connect", () => {
    s.destroy();
    resolve(true);
  });
  s.once("timeout", () => {
    s.destroy();
    resolve(false);
  });
  s.once("error", () => resolve(false));
  return promise;
}

/** cloudflared's /ready: 200 with readyConnections > 0 once registered with Cloudflare. */
async function tunnelReady(): Promise<{ up: boolean; connections: number }> {
  try {
    const r = await fetch(`http://${METRICS}/ready`, { signal: AbortSignal.timeout(800) });
    const j = (await r.json()) as { readyConnections?: number };
    return { up: true, connections: r.ok ? (j.readyConnections ?? 0) : 0 };
  } catch {
    return { up: false, connections: 0 };
  }
}

/** Exclusive lock with stale-owner recovery, so concurrent windows don't double-start. */
function withLock<T>(fn: () => Promise<T>): Promise<T | "busy"> {
  mkdirSync(RUN, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(LOCK, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return fn().finally(() => rmSync(LOCK, { force: true }));
    } catch {
      const owner = Number(readFileSync(LOCK, "utf8") || "0");
      try {
        if (owner) process.kill(owner, 0);
        return Promise.resolve("busy");
      } catch {
        rmSync(LOCK, { force: true }); // previous holder died
      }
    }
  }
  return Promise.resolve("busy");
}

function launch(cmd: string, args: string[], log: string): Proc {
  const fd = openSync(dataPath(cfg, `logs/${log}`), "w", 0o600);
  const child = spawn(cmd, args, { cwd: ROOT, detached: true, stdio: ["ignore", fd, fd] });
  child.unref();
  closeSync(fd);
  return { pid: child.pid!, started_ms: Date.now() };
}

async function up() {
  mkdirSync(dataPath(cfg, "logs"), { recursive: true, mode: 0o700 });
  return withLock(async () => {
    const s = readState();
    const started: string[] = [];
    if (!ours(s.bridge, "cli.ts start") && !(await portOpen(cfg.ingest.port))) {
      s.bridge = launch(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "bridge/src/cli.ts"), "start"], "bridge.out.log");
      started.push("bridge");
    }
    if (!ours(s.tunnel, "cloudflared") && !(await tunnelReady()).up) {
      if (!CLOUDFLARED) throw new Error("cloudflared not found");
      if (!existsSync(TUNNEL_TOKEN)) throw new Error("tunnel token file missing");
      s.tunnel = launch(CLOUDFLARED, ["tunnel", "--no-autoupdate", "--metrics", METRICS, "run", "--token-file", TUNNEL_TOKEN], "cloudflared.log");
      started.push("tunnel");
    }
    writeState(s);
    return started;
  });
}

async function down() {
  const s = readState();
  const stopped: string[] = [];
  for (const [name, marker] of [["bridge", "cli.ts start"], ["tunnel", "cloudflared"]] as const) {
    const p = s[name];
    if (!ours(p, marker)) continue;
    process.kill(p!.pid, "SIGTERM");
    for (let i = 0; i < 30 && ours(p, marker); i += 1) await new Promise((r) => setTimeout(r, 100));
    if (ours(p, marker)) process.kill(p!.pid, "SIGKILL");
    stopped.push(name);
  }
  writeState({});
  return stopped;
}

async function status() {
  const s = readState();
  const bridgeUp = await portOpen(cfg.ingest.port);
  const t = await tunnelReady();
  let health: { status: string; reasons: string[]; observers_current: number; pending: number; subscriptions: number } | null = null;
  if (bridgeUp) {
    const core = createCore(cfg, systemClock);
    try {
      const h = healthReport(core);
      health = {
        status: h.status,
        reasons: h.reasons,
        observers_current: h.observers.filter((o) => o.freshness === "current").length,
        pending: h.queue.pending,
        subscriptions: h.subscriptions.active,
      };
    } finally {
      core.store.close();
    }
  }
  return {
    bridge: bridgeUp ? (ours(s.bridge, "cli.ts start") ? "running" : "running_external") : "stopped",
    tunnel: !t.up ? "stopped" : t.connections > 0 ? "connected" : "connecting",
    tunnel_connections: t.connections,
    oauth_issuer: cfg.oauth.enabled ? cfg.oauth.issuer : null,
    health,
  };
}

const cmd = process.argv[2];
try {
  if (cmd === "up") {
    const r = await up();
    console.log(JSON.stringify({ ok: true, started: r === "busy" ? [] : r, busy: r === "busy", status: await status() }));
  } else if (cmd === "down") {
    console.log(JSON.stringify({ ok: true, stopped: await down() }));
  } else if (cmd === "status") {
    console.log(JSON.stringify({ ok: true, status: await status() }));
  } else {
    console.error("usage: supervisor.ts up|down|status");
    process.exitCode = 2;
  }
} catch (e) {
  // Category only: never echo paths or tokens.
  console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message.slice(0, 120) : "failed" }));
  process.exitCode = 1;
}
