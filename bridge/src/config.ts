import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

// Defaults are project choices, not platform guarantees; docs/configuration.md
// gives the reason for each. Secrets are never values here, only file paths.

const LOOPBACK = z.enum(["127.0.0.1", "::1"]);
const ms = (def: number, min = 0) => z.number().int().min(min).default(def);
/** 0 asks the OS for an ephemeral port (tests); otherwise an unprivileged port. */
const port = (def: number) => z.union([z.literal(0), z.number().int().min(1024).max(65535)]).default(def);
const MIN = 60_000;
const HOUR = 60 * MIN;

const Project = z
  .object({
    root: z.string().min(1),
    label: z.string().min(1).max(80),
    enabled: z.boolean().default(true),
    /**
     * Opt out of session detail for this root (`false`), or force it on (`true`).
     * Omitted follows `projects.reports`: included when that is "all".
     */
    preview: z.boolean().optional(),
  })
  .strict();

export const ConfigSchema = z
  .object({
    data_dir: z.string().default("~/Library/Application Support/tern-dot-bridge"),
    /** Local kill switch: false stops every outbound delivery and makes tools report export disabled. */
    export_enabled: z.boolean().default(true),
    /** Always false: the bridge sends no telemetry. */
    telemetry: z.literal(false).default(false),
    simulation: z.object({ enabled: z.boolean().default(false) }).strict().prefault({}),
    ingest: z
      .object({
        host: LOOPBACK.default("127.0.0.1"),
        port: port(47821),
        token_file: z.string().default("secrets/ingest.token"),
        max_body_bytes: z.number().int().min(1024).max(1_048_576).default(262_144),
      })
      .strict()
      .prefault({}),
    /** Public listener: MCP (OAuth access tokens only) plus the OAuth authorization server routes. Tunnel/HTTPS targets this. */
    mcp: z
      .object({
        host: LOOPBACK.default("127.0.0.1"),
        port: port(47822),
        path: z.string().regex(/^\/[A-Za-z0-9/_-]*$/).default("/mcp"),
        /** Host header values this listener answers for: the tunnel or approved HTTPS hostname, plus loopback. */
        allowed_hosts: z.array(z.string().min(1)).default(["127.0.0.1", "localhost"]),
        /** The only principal that owns this installation's sessions. */
        owner_principal: z.string().min(1).default("owner"),
      })
      .strict()
      .prefault({}),
    /** Loopback-only MCP listener for local clients (tests, Inspector) using static tokens; never tunneled. */
    local_mcp: z
      .object({
        enabled: z.boolean().default(true),
        host: LOOPBACK.default("127.0.0.1"),
        port: port(47823),
        tokens_file: z.string().default("secrets/local-tokens.json"),
      })
      .strict()
      .prefault({}),
    /** Built-in single-user OAuth 2.1 authorization server (ChatGPT cannot present static API keys). */
    oauth: z
      .object({
        enabled: z.boolean().default(false),
        /** Exact issuer identifier (https URL); also the base of the authorization server endpoints. */
        issuer: z.string().url().nullable().default(null),
        /** Canonical MCP resource identifier (https URL of the MCP endpoint), echoed as `resource` and bound into tokens. */
        resource: z.string().url().nullable().default(null),
        scopes: z.array(z.string().regex(/^[a-z][a-z0-9._:-]*$/)).min(1).default(["tern.read"]),
        access_token_ttl_ms: ms(60 * MIN, MIN),
        refresh_token_ttl_ms: ms(30 * 24 * HOUR, HOUR),
        code_ttl_ms: ms(5 * MIN, 30_000),
        pending_ttl_ms: ms(10 * MIN, MIN),
        allowed_redirect_uris: z.array(z.string().url()).default(["https://chatgpt.com/connector_platform_oauth_redirect"]),
        allowed_redirect_prefixes: z.array(z.string().url()).default(["https://chatgpt.com/connector/oauth/"]),
        /** Hosts whose https client_id URLs may be fetched as Client ID Metadata Documents. */
        cimd_allowed_hosts: z.array(z.string().min(1)).default(["chatgpt.com"]),
        max_clients: z.number().int().min(1).max(200).default(20),
      })
      .strict()
      .prefault({}),
    observer: z
      .object({
        poll_interval_ms: ms(1000, 250),
        lease_ttl_ms: ms(5000, 1000),
        standby_heartbeat_ms: ms(3000, 500),
        backoff_max_ms: ms(30_000, 1000),
      })
      .strict()
      .prefault({}),
    state: z
      .object({
        idle_debounce_ms: ms(2500),
        input_debounce_ms: ms(900),
        stale_after_ms: ms(10_000, 1000),
        /** A snapshot arriving after this much silence is reconciliation, flagged delayed. */
        gap_after_ms: ms(30_000, 1000),
        /** How long an actionable delivery waits for a fresh observation when its session is stale. */
        stale_hold_ms: ms(30_000),
        sweep_interval_ms: ms(2000, 200),
      })
      .strict()
      .prefault({}),
    projects: z
      .object({
        /** Sessions outside listed roots: exported as metadata with an anonymous label, or excluded. */
        unlisted: z.enum(["anonymous", "exclude"]).default("anonymous"),
        /**
         * Session detail (directory name, git branch, question text, turn excerpt).
         * "all" (default) includes every project that does not set preview:false.
         * "opt_in" restores the old per-project preview:true switch.
         * "off" exports metadata only.
         */
        reports: z.enum(["all", "opt_in", "off"]).default("all"),
        list: z.array(Project).max(200).default([]),
        exclude_programs: z.array(z.string()).default([]),
      })
      .strict()
      .prefault({}),
    privacy: z
      .object({
        preview_max_chars: z.number().int().min(40).max(500).default(500),
        /** Full transcript export is not implemented in this version; only "off" validates. */
        transcripts: z.literal("off").default("off"),
      })
      .strict()
      .prefault({}),
    events: z
      .object({
        ttl_default_ms: ms(24 * HOUR, MIN),
        ttl_min_ms: ms(5 * MIN, MIN),
        ttl_max_ms: ms(7 * 24 * HOUR, MIN),
        /** Grant `ttlMs: null` (no expiry) requests. Off: such requests get ttl_max_ms. */
        allow_no_expiry: z.boolean().default(false),
        verification_cache_ms: ms(24 * HOUR),
        challenge_timeout_ms: ms(10_000, 1000),
        rotation_grace_ms: ms(10 * MIN),
        max_subscriptions: z.number().int().min(1).max(1000).default(50),
        digest_window_ms: ms(10 * MIN, 10_000),
        payload_max_bytes: z.number().int().min(1024).max(262_144).default(8192),
        /** Test-only escape hatch for loopback receivers; config check refuses it outside simulation. */
        allow_insecure_callbacks: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    delivery: z
      .object({
        max_attempts: z.number().int().min(1).max(20).default(6),
        base_backoff_ms: ms(2000, 100),
        max_backoff_ms: ms(15 * MIN, 1000),
        timeout_ms: ms(10_000, 1000),
        concurrency: z.number().int().min(1).max(16).default(4),
        max_event_age_ms: ms(24 * HOUR, MIN),
        poll_interval_ms: ms(1000, 50),
      })
      .strict()
      .prefault({}),
    retention: z
      .object({
        history_days: z.number().int().min(1).max(90).default(7),
        outbox_max_entries: z.number().int().min(100).default(10_000),
        outbox_max_bytes: z.number().int().min(65_536).default(32 * 1024 * 1024),
        outbox_warn_ratio: z.number().min(0.1).max(1).default(0.8),
      })
      .strict()
      .prefault({}),
    logs: z
      .object({
        file: z.string().default("logs/bridge.log"),
        max_bytes: z.number().int().min(65_536).default(5 * 1024 * 1024),
        keep: z.number().int().min(1).max(10).default(3),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.events.allow_insecure_callbacks && !c.simulation.enabled) {
      ctx.addIssue({ code: "custom", path: ["events", "allow_insecure_callbacks"], message: "only allowed with simulation.enabled" });
    }
    if (c.events.ttl_min_ms > c.events.ttl_max_ms) {
      ctx.addIssue({ code: "custom", path: ["events", "ttl_min_ms"], message: "must be <= ttl_max_ms" });
    }
    const ports = [c.ingest.port, c.mcp.port, ...(c.local_mcp.enabled ? [c.local_mcp.port] : [])].filter((p) => p !== 0);
    if (new Set(ports).size !== ports.length) {
      ctx.addIssue({ code: "custom", path: ["mcp", "port"], message: "ingestion, public MCP and local MCP must use separate listeners" });
    }
    if (c.oauth.enabled) {
      for (const key of ["issuer", "resource"] as const) {
        const v = c.oauth[key];
        if (!v || !v.startsWith("https://")) ctx.addIssue({ code: "custom", path: ["oauth", key], message: "required https URL when oauth.enabled" });
      }
    }
  });

export type Config = z.infer<typeof ConfigSchema>;

export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** Resolves a data-dir-relative path. */
export function dataPath(cfg: Config, p: string): string {
  const e = expandHome(p);
  return isAbsolute(e) ? e : resolve(expandHome(cfg.data_dir), e);
}

/** Removes // and /* *\/ comments outside strings, so the example config can be commented. */
export function stripJsonComments(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i += 1;
    } else if (c === '"') {
      inString = true;
      out += c;
      i += 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

export function loadConfig(path: string | null): Config {
  return ConfigSchema.parse(path ? JSON.parse(stripJsonComments(readFileSync(path, "utf8"))) : {});
}
