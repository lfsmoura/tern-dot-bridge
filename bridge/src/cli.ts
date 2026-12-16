#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { startBridge } from "./app.ts";
import { systemClock } from "./clock.ts";
import { type Config, dataPath, expandHome, loadConfig } from "./config.ts";
import { createCore } from "./core.ts";
import { healthReport } from "./health.ts";
import { parseLocalTokens, sha256hex } from "./listeners.ts";
import { listSessions } from "./mcp/tools.ts";
import { bumpRevocationEpoch } from "./events/subscriptions.ts";
import { OAuthServer } from "./oauth/server.ts";
import { runSimulation } from "./simulate.ts";

const USAGE = `tern-dot-bridge <command> [--config FILE]

  start                         run the bridge in the foreground (Ctrl-C stops it cleanly)
  init                          create the data directory and the observer's ingest secret (0600)
  config check                  validate the configuration and print a non-secret summary
  health [--json]               bridge health from the local database (no network)
  preview-export                show exactly what tools/events would export right now
  token create-local --id ID [--principal P]   print a new loopback-only MCP token once
  token rotate-ingest           replace the observer's ingest secret
  oauth pending | approve CODE | deny CODE | grants | revoke-all
  simulate                      run the full pipeline against the mock observer and mock receiver
  launchagent print             print a LaunchAgent plist for review (installs nothing)
  purge --yes                   delete the bridge database, logs and secrets (uninstall data)

Config defaults to ~/Library/Application Support/tern-dot-bridge/config.jsonc when present.`;

function write600(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function configPath(arg: string | undefined): string | null {
  if (arg) return resolve(arg);
  const def = join(homedir(), "Library/Application Support/tern-dot-bridge/config.jsonc");
  return existsSync(def) ? def : null;
}

function summary(cfg: Config) {
  const warnings: string[] = [];
  if (!cfg.oauth.enabled) warnings.push("oauth.enabled is false: ChatGPT cannot authenticate (it cannot send static API keys); only the loopback MCP listener is usable.");
  if (cfg.oauth.enabled && !cfg.mcp.allowed_hosts.includes(new URL(cfg.oauth.issuer!).hostname)) warnings.push("the issuer hostname is not in mcp.allowed_hosts; public requests will be refused (421).");
  if (cfg.projects.reports === "all") warnings.push("session reports are on: redacted question text, turn excerpts, directory names and git branches can leave this Mac, except for roots with preview:false.");
  else if (cfg.projects.list.length === 0 && cfg.projects.unlisted === "anonymous") warnings.push("no projects listed: every observed session is exported as an anonymous 'Unlisted project'.");
  if (cfg.projects.reports === "opt_in" && cfg.projects.list.some((p) => p.preview)) warnings.push("question previews are enabled for some projects: bounded, redacted agent text will leave this Mac for those projects.");
  return {
    data_dir: expandHome(cfg.data_dir),
    export_enabled: cfg.export_enabled,
    listeners: { ingest: `${cfg.ingest.host}:${cfg.ingest.port}`, public_mcp: `${cfg.mcp.host}:${cfg.mcp.port}${cfg.mcp.path}`, local_mcp: cfg.local_mcp.enabled ? `${cfg.local_mcp.host}:${cfg.local_mcp.port}${cfg.mcp.path}` : "disabled" },
    oauth: { enabled: cfg.oauth.enabled, issuer: cfg.oauth.issuer, resource: cfg.oauth.resource },
    reports: cfg.projects.reports,
    projects: cfg.projects.list.map((p) => ({ label: p.label, enabled: p.enabled, preview: p.preview ?? null })),
    unlisted_projects: cfg.projects.unlisted,
    transcripts: cfg.privacy.transcripts,
    simulation: cfg.simulation.enabled,
    warnings,
  };
}

const LAUNCH_AGENT = (node: string, cli: string, cfg: string | null, logDir: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.tern-dot-bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>${cli}</string>
    <string>start</string>${cfg ? `\n    <string>--config</string>\n    <string>${cfg}</string>` : ""}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${logDir}/launchd.out.log</string>
  <key>StandardErrorPath</key><string>${logDir}/launchd.err.log</string>
</dict>
</plist>
`;

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { config: { type: "string" }, json: { type: "boolean" }, id: { type: "string" }, principal: { type: "string" }, yes: { type: "boolean" } },
  });
  const [cmd, sub, arg] = positionals;
  const cfgFile = configPath(values.config);
  const cfg = loadConfig(cfgFile);
  const out = (v: unknown) => process.stdout.write(`${typeof v === "string" ? v : JSON.stringify(v, null, 2)}\n`);

  switch (cmd) {
    case "start": {
      const bridge = await startBridge(cfg);
      out(`tern-dot-bridge listening: ingest 127.0.0.1:${bridge.ports.ingest}, public MCP :${bridge.ports.mcp}${cfg.mcp.path}${bridge.ports.local ? `, local MCP :${bridge.ports.local}` : ""}`);
      const stop = async () => {
        await bridge.close();
        process.exit(0);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return;
    }
    case "init": {
      const dir = expandHome(cfg.data_dir);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const token = dataPath(cfg, cfg.ingest.token_file);
      if (!existsSync(token)) write600(token, `${randomBytes(32).toString("base64url")}\n`);
      out({ data_dir: dir, ingest_token_file: token, note: "The Tern observer reads this file; it is never printed." });
      return;
    }
    case "config":
      if (sub !== "check") break;
      out({ config_file: cfgFile ?? "(defaults)", ...summary(cfg) });
      return;
    case "health": {
      const core = createCore(cfg, systemClock);
      const h = healthReport(core);
      out(values.json ? h : { status: h.status, reasons: h.reasons, observers: h.observers.map((o) => ({ scope: o.scope_id, freshness: o.freshness, last_snapshot_age_ms: o.last_snapshot_age_ms })), queue: h.queue, subscriptions: h.subscriptions.active });
      core.store.close();
      return;
    }
    case "preview-export": {
      const core = createCore(cfg, systemClock);
      out({
        what_leaves_this_mac: "Only the fields below (tool results) and the same fields inside event payloads; never paths, commands, pane ids, transcripts or agent text unless a project enables preview.",
        export_enabled: cfg.export_enabled,
        preview_projects: cfg.projects.list.filter((p) => p.enabled && p.preview).map((p) => p.label),
        sample: listSessions(core, { scope: "live", limit: 5 }),
      });
      core.store.close();
      return;
    }
    case "token": {
      if (sub === "create-local") {
        if (!values.id) break;
        const p = dataPath(cfg, cfg.local_mcp.tokens_file);
        const file = existsSync(p) ? parseLocalTokens(readFileSync(p, "utf8")) : { tokens: [] };
        const token = `tdl_${randomBytes(32).toString("base64url")}`;
        file.tokens = file.tokens.filter((t) => t.id !== values.id).concat({ id: values.id, principal: values.principal ?? cfg.mcp.owner_principal, sha256: sha256hex(token) });
        write600(p, JSON.stringify(file, null, 2));
        out(`${token}\n(shown once; only its hash is stored in ${p}; valid on the loopback-only listener)`);
        return;
      }
      if (sub === "rotate-ingest") {
        write600(dataPath(cfg, cfg.ingest.token_file), `${randomBytes(32).toString("base64url")}\n`);
        out("ingest secret replaced; reload the Tern plugin (`tern plugin reload`) so the observer reads it.");
        return;
      }
      break;
    }
    case "oauth": {
      const core = createCore(cfg, systemClock);
      const oauth = new OAuthServer({ store: core.store, config: cfg, clock: systemClock, fetchClientMetadata: async () => null });
      if (sub === "pending") out(oauth.listPending());
      else if (sub === "approve" && arg) out(oauth.approve(arg) ? "approved: return to the browser page" : "no such pending request");
      else if (sub === "deny" && arg) out(oauth.deny(arg) ? "denied" : "no such pending request");
      else if (sub === "grants") out(oauth.listGrants());
      else if (sub === "revoke-all") {
        const n = oauth.revokeAll();
        // This process is not the running bridge: end subscriptions in the shared DB, and bump the
        // revocation epoch so a subscribe that is mid-verification in the bridge cannot commit.
        core.store.tx(() => {
          bumpRevocationEpoch(core.store, cfg.mcp.owner_principal);
          core.store.run("UPDATE subscriptions SET status = 'revoked', status_reason = 'oauth_access_revoked' WHERE principal = ? AND status = 'active'", cfg.mcp.owner_principal);
          core.store.run(
            "UPDATE deliveries SET status = 'canceled', status_reason = 'oauth_access_revoked' WHERE status = 'pending' AND subscription_id IN (SELECT id FROM subscriptions WHERE principal = ?)",
            cfg.mcp.owner_principal,
          );
          core.store.run("DELETE FROM digest_claims WHERE delivery_id IN (SELECT id FROM deliveries WHERE status != 'pending')");
          core.store.run("DELETE FROM digest_items WHERE subscription_id IN (SELECT id FROM subscriptions WHERE principal = ?)", cfg.mcp.owner_principal);
        });
        out(`revoked ${n} token(s) and every active subscription`);
      } else {
        core.store.close();
        break;
      }
      core.store.close();
      return;
    }
    case "simulate": {
      await runSimulation(out);
      return;
    }
    case "launchagent":
      if (sub !== "print") break;
      out(LAUNCH_AGENT(process.execPath, resolve(import.meta.dirname, "cli.ts"), cfgFile, dataPath(cfg, "logs")));
      out("<!-- Review, then save as ~/Library/LaunchAgents/local.tern-dot-bridge.plist and `launchctl bootstrap gui/$(id -u) <file>`. Not installed by this command. -->");
      return;
    case "purge": {
      if (!values.yes) {
        out(`would delete ${expandHome(cfg.data_dir)} (database, logs, secrets). Re-run with --yes.`);
        return;
      }
      rmSync(expandHome(cfg.data_dir), { recursive: true, force: true });
      out("deleted. Also remove the Tern plugin (`tern plugin unlink tern-dot-observer`) and the ChatGPT plugin from ChatGPT's Plugins page.");
      return;
    }
  }
  out(USAGE);
  process.exitCode = cmd ? 2 : 0;
}

await main(process.argv.slice(2));
