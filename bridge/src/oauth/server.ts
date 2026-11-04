import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Clock } from "../clock.ts";
import { iso } from "../clock.ts";
import type { Config } from "../config.ts";
import type { Store } from "../store/db.ts";
import { errorPage, messagePage, pendingPage } from "./pages.ts";

// Single-user OAuth 2.1 authorization server (authorization code + PKCE S256,
// public clients only) for ChatGPT, which cannot present static keys.
// Approval is a human step: the authorize page shows a short code that the
// owner confirms with `tern-dot-bridge oauth approve <CODE>` from another
// process, so every piece of flow state lives in SQLite. Only SHA-256 hashes
// of codes, tokens and status-page request ids are stored.

const DDL = `
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  fetched_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_pending (
  request_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  state TEXT,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  status TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_pending_code ON oauth_pending (user_code, status);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  principal TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  used_ms INTEGER
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  family_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  scopes TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  rotated_ms INTEGER,
  revoked_ms INTEGER
);
CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens (family_id);
`;

const MAX_BODY = 16 * 1024;
const MAX_PENDING = 10;
const MAX_PENDING_PER_CLIENT = 3;
const CIMD_CACHE_MS = 60 * 60_000;
const DAY = 24 * 60 * 60_000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const PKCE = /^[A-Za-z0-9._~-]{43,128}$/;
const CALLBACK_SUFFIX = /^[A-Za-z0-9_-][A-Za-z0-9._~-]*$/;

/** Pending statuses: pending → approved → done (code issued) | denied → done. */
type PendingStatus = "pending" | "approved" | "denied" | "done";

type ClientRow = { client_id: string; kind: "dcr" | "cimd"; client_name: string | null; redirect_uris: string; created_ms: number; fetched_ms: number };
type PendingRow = {
  request_hash: string;
  user_code: string;
  client_id: string;
  client_name: string | null;
  redirect_uri: string;
  scopes: string;
  state: string | null;
  code_challenge: string;
  resource: string;
  status: PendingStatus;
  created_ms: number;
  expires_ms: number;
};
type CodeRow = {
  code_hash: string;
  family_id: string;
  client_id: string;
  redirect_uri: string;
  scopes: string;
  code_challenge: string;
  resource: string;
  principal: string;
  created_ms: number;
  expires_ms: number;
  used_ms: number | null;
};
type TokenRow = {
  token_hash: string;
  kind: "access" | "refresh";
  family_id: string;
  client_id: string;
  principal: string;
  scopes: string;
  resource: string;
  created_ms: number;
  expires_ms: number;
  rotated_ms: number | null;
  revoked_ms: number | null;
};
type Client = { client_id: string; client_name: string | null; redirect_uris: string[] };

type Settings = { issuer: string; resource: string; base: string; prmUrl: string; prmPaths: Set<string>; asPath: string };
type Route = { method: "GET" | "POST"; run: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void };

export type OAuthGrant = { principal: string; client_id: string; scopes: string[]; expires_ms: number };

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = () => randomBytes(32).toString("base64url");

function userCode(): string {
  let out = "";
  for (let i = 0; i < 8; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

/** Live = usable now: not revoked, not expired, and (for refresh tokens) not yet rotated. */
const LIVE = "revoked_ms IS NULL AND expires_ms > ? AND (kind = 'access' OR rotated_ms IS NULL)";

export class OAuthServer {
  readonly #store: Store;
  readonly #cfg: Config;
  readonly #clock: Clock;
  readonly #fetch: (url: string) => Promise<unknown>;
  readonly #onRevoked: ((principal: string) => void) | undefined;
  readonly #s: Settings | null;
  readonly #routes: Map<string, Route>;

  constructor(opts: { store: Store; config: Config; clock: Clock; fetchClientMetadata: (url: string) => Promise<unknown>; onRevoked?: (principal: string) => void }) {
    this.#store = opts.store;
    this.#cfg = opts.config;
    this.#clock = opts.clock;
    this.#fetch = opts.fetchClientMetadata;
    this.#onRevoked = opts.onRevoked;
    this.#store.db.exec(DDL);
    const { enabled, issuer, resource } = opts.config.oauth;
    this.#s = enabled && issuer && resource ? settings(issuer, resource, opts.config.mcp.path) : null;
    this.#routes = new Map();
    const s = this.#s;
    if (!s) return;
    const meta = () => this.#protectedResourceMetadata(s);
    for (const p of s.prmPaths) this.#routes.set(p, { method: "GET", run: (_q, res) => sendJson(res, 200, meta()) });
    this.#routes.set(s.asPath, { method: "GET", run: (_q, res) => sendJson(res, 200, this.#serverMetadata(s)) });
    this.#routes.set(`${s.base}/oauth/authorize`, { method: "GET", run: (_q, res, url) => this.#authorize(s, res, url) });
    this.#routes.set(`${s.base}/oauth/authorize/status`, { method: "GET", run: (_q, res, url) => this.#status(s, res, url) });
    this.#routes.set(`${s.base}/oauth/token`, { method: "POST", run: (req, res) => this.#token(s, req, res) });
    this.#routes.set(`${s.base}/oauth/register`, { method: "POST", run: (req, res) => this.#register(req, res) });
    this.#routes.set(`${s.base}/oauth/revoke`, { method: "POST", run: (req, res) => this.#revoke(req, res) });
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const route = this.#routes.get(url.pathname);
    if (!route) return false;
    try {
      if (req.method !== route.method) {
        res.setHeader("Allow", route.method);
        sendJson(res, 405, { error: "invalid_request", error_description: `use ${route.method}` });
        return true;
      }
      await route.run(req, res, url);
    } catch {
      if (!res.headersSent) sendJson(res, 500, { error: "server_error" });
      else res.destroy();
    }
    return true;
  }

  verifyAccessToken(token: string): OAuthGrant | null {
    const s = this.#s;
    if (!s || !token) return null;
    const row = this.#store.get<TokenRow>("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'", sha256(token));
    if (!row || row.revoked_ms !== null || row.expires_ms <= this.#clock.now() || row.resource !== s.resource) return null;
    return { principal: row.principal, client_id: row.client_id, scopes: row.scopes.split(" "), expires_ms: row.expires_ms };
  }

  challenge(error?: "invalid_token" | "insufficient_scope"): string {
    const parts = [`scope="${this.#cfg.oauth.scopes.join(" ")}"`];
    if (this.#s) parts.unshift(`resource_metadata="${this.#s.prmUrl}"`);
    if (error) parts.push(`error="${error}"`);
    return `Bearer ${parts.join(", ")}`;
  }

  listPending(): Array<{ code: string; client_id: string; client_name: string | null; redirect_uri: string; scopes: string[]; created_ms: number; expires_ms: number }> {
    return this.#store
      .all<PendingRow>("SELECT * FROM oauth_pending WHERE status = 'pending' AND expires_ms > ? ORDER BY created_ms", this.#clock.now())
      .map((r) => ({
        code: r.user_code,
        client_id: r.client_id,
        client_name: r.client_name,
        redirect_uri: r.redirect_uri,
        scopes: r.scopes.split(" "),
        created_ms: r.created_ms,
        expires_ms: r.expires_ms,
      }));
  }

  approve(code: string): boolean {
    return this.#decide(code, "approved");
  }

  deny(code: string): boolean {
    return this.#decide(code, "denied");
  }

  listGrants(): Array<{ client_id: string; created_ms: number; expires_ms: number; kind: "access" | "refresh" }> {
    return this.#store.all(`SELECT client_id, created_ms, expires_ms, kind FROM oauth_tokens WHERE ${LIVE} ORDER BY created_ms, kind`, this.#clock.now());
  }

  revokeAll(): number {
    const now = this.#clock.now();
    const n = this.#store.tx(() => {
      const r = this.#store.run("UPDATE oauth_tokens SET revoked_ms = ? WHERE revoked_ms IS NULL", now);
      // Outstanding codes and approvals would otherwise mint fresh tokens after the purge.
      this.#store.run("DELETE FROM oauth_codes WHERE used_ms IS NULL");
      this.#store.run("UPDATE oauth_pending SET status = 'denied' WHERE status IN ('pending', 'approved')");
      return Number(r.changes);
    });
    this.#notifyRevoked();
    return n;
  }

  // Metadata -----------------------------------------------------------------

  #protectedResourceMetadata(s: Settings) {
    return {
      resource: s.resource,
      authorization_servers: [s.issuer],
      scopes_supported: this.#cfg.oauth.scopes,
      bearer_methods_supported: ["header"],
      resource_name: "Tern dot bridge",
    };
  }

  #serverMetadata(s: Settings) {
    const ep = (p: string) => `${s.issuer.replace(/\/$/, "")}${p}`;
    return {
      issuer: s.issuer,
      authorization_endpoint: ep("/oauth/authorize"),
      token_endpoint: ep("/oauth/token"),
      registration_endpoint: ep("/oauth/register"),
      revocation_endpoint: ep("/oauth/revoke"),
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: this.#cfg.oauth.scopes,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    };
  }

  // Authorization endpoint -----------------------------------------------------

  async #authorize(s: Settings, res: ServerResponse, url: URL): Promise<void> {
    const q = url.searchParams;
    const dup = (k: string) => q.getAll(k).length > 1;
    const clientId = q.get("client_id");
    const redirectUri = q.get("redirect_uri");
    // Until client and redirect_uri are verified, errors are shown here and never redirected.
    if (!clientId || dup("client_id")) return sendHtml(res, 400, errorPage("The request has no single client_id."));
    if (!redirectUri || dup("redirect_uri")) return sendHtml(res, 400, errorPage("The request has no single redirect_uri."));
    const client = await this.#resolveClient(clientId);
    if (typeof client === "string") return sendHtml(res, 400, errorPage(client));
    if (!client.redirect_uris.includes(redirectUri) || !this.#redirectAllowed(redirectUri)) {
      return sendHtml(res, 400, errorPage("The redirect_uri is not registered for this client or not allowed by this bridge."));
    }

    const state = dup("state") ? null : q.get("state");
    const fail = (error: string, description: string) =>
      redirect(res, withParams(redirectUri, { error, error_description: description, state, iss: s.issuer }));
    const known = ["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method", "resource"];
    if (known.some(dup)) return fail("invalid_request", "repeated parameter");
    if (q.get("response_type") !== "code") return fail("unsupported_response_type", "only response_type=code is supported");
    const challenge = q.get("code_challenge");
    if (q.get("code_challenge_method") !== "S256" || !challenge) return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request", "malformed code_challenge");
    const resource = q.get("resource");
    if (!resource) return fail("invalid_request", "resource is required");
    if (resource !== s.resource) return fail("invalid_target", "unknown resource");
    const scopes = parseScopes(q.get("scope"), this.#cfg.oauth.scopes);
    if (!scopes) return fail("invalid_scope", "requested scope is not supported");

    const now = this.#clock.now();
    this.#prune(now);
    const open = this.#store.get<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_pending WHERE status IN ('pending', 'approved') AND expires_ms > ?", now)!.n;
    if (open >= MAX_PENDING) return fail("temporarily_unavailable", "too many authorization requests are waiting for approval");
    // One client cannot occupy every slot and lock the owner out.
    const mine = this.#store.get<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_pending WHERE client_id = ? AND status IN ('pending', 'approved') AND expires_ms > ?", client.client_id, now)!.n;
    if (mine >= MAX_PENDING_PER_CLIENT) return fail("temporarily_unavailable", "this client already has requests waiting for approval");

    const requestId = secret();
    let code = userCode();
    while (this.#store.get("SELECT 1 FROM oauth_pending WHERE user_code = ? AND status IN ('pending', 'approved')", code)) code = userCode();
    const expires = now + this.#cfg.oauth.pending_ttl_ms;
    this.#store.run(
      `INSERT INTO oauth_pending (request_hash, user_code, client_id, client_name, redirect_uri, scopes, state, code_challenge, resource, status, created_ms, expires_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      sha256(requestId), code, client.client_id, client.client_name, redirectUri, scopes.join(" "), state, challenge, resource, now, expires,
    );
    const statusUrl = `${s.base}/oauth/authorize/status?request=${requestId}`;
    sendHtml(res, 200, pendingPage({ code, clientName: client.client_name, clientId: client.client_id, redirectUri, scopes, expiresAt: iso(expires), statusUrl }));
  }

  #status(s: Settings, res: ServerResponse, url: URL): void {
    const requestId = url.searchParams.get("request") ?? "";
    const hash = sha256(requestId);
    const row = requestId ? this.#store.get<PendingRow>("SELECT * FROM oauth_pending WHERE request_hash = ?", hash) : undefined;
    if (!row) return sendHtml(res, 404, messagePage("Unknown request", "This authorization request does not exist. Start again from ChatGPT."));
    const now = this.#clock.now();
    const back = (params: Record<string, string | null>) => redirect(res, withParams(row.redirect_uri, { ...params, state: row.state, iss: s.issuer }));
    // Each terminal transition is a conditional UPDATE so two concurrent polls cannot both redirect.
    const close = (from: PendingStatus) => Number(this.#store.run("UPDATE oauth_pending SET status = 'done' WHERE request_hash = ? AND status = ?", hash, from).changes) > 0;

    if ((row.status === "pending" || row.status === "approved") && row.expires_ms <= now) {
      if (close(row.status)) return back({ error: "access_denied", error_description: "authorization request expired" });
    } else if (row.status === "pending") {
      return sendHtml(
        res,
        200,
        pendingPage({
          code: row.user_code,
          clientName: row.client_name,
          clientId: row.client_id,
          redirectUri: row.redirect_uri,
          scopes: row.scopes.split(" "),
          expiresAt: iso(row.expires_ms),
          statusUrl: `${s.base}/oauth/authorize/status?request=${requestId}`,
        }),
      );
    } else if (row.status === "denied") {
      if (close("denied")) return back({ error: "access_denied", error_description: "the owner refused this request" });
    } else if (row.status === "approved") {
      const code = secret();
      const issued = this.#store.tx(() => {
        if (!close("approved")) return false;
        this.#store.run(
          `INSERT INTO oauth_codes (code_hash, family_id, client_id, redirect_uri, scopes, code_challenge, resource, principal, created_ms, expires_ms, used_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          sha256(code), randomBytes(16).toString("hex"), row.client_id, row.redirect_uri, row.scopes, row.code_challenge, row.resource,
          this.#cfg.mcp.owner_principal, now, now + this.#cfg.oauth.code_ttl_ms,
        );
        return true;
      });
      if (issued) return back({ code });
    }
    sendHtml(res, 410, messagePage("Request already completed", "This authorization request has already finished. Close this tab."));
  }

  #decide(code: string, to: "approved" | "denied"): boolean {
    const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (normalized.length !== 8) return false;
    const r = this.#store.run(
      "UPDATE oauth_pending SET status = ? WHERE user_code = ? AND status = 'pending' AND expires_ms > ?",
      to, normalized, this.#clock.now(),
    );
    return Number(r.changes) > 0;
  }

  async #resolveClient(clientId: string): Promise<Client | string> {
    if (!clientId.startsWith("https://")) {
      const row = this.#store.get<ClientRow>("SELECT * FROM oauth_clients WHERE client_id = ? AND kind = 'dcr'", clientId);
      return row ? toClient(row) : "Unknown client_id. The client must register first.";
    }
    let u: URL;
    try {
      u = new URL(clientId);
    } catch {
      return "The client_id is not a valid URL.";
    }
    if (u.href !== clientId || u.username || u.password || u.search || u.hash || u.pathname === "/") {
      return "The client_id is not an acceptable client metadata document URL.";
    }
    if (!this.#cfg.oauth.cimd_allowed_hosts.includes(u.host)) return `Client metadata documents from ${u.host} are not allowed.`;
    const now = this.#clock.now();
    const cached = this.#store.get<ClientRow>("SELECT * FROM oauth_clients WHERE client_id = ? AND kind = 'cimd'", clientId);
    if (cached && now - cached.fetched_ms < CIMD_CACHE_MS) return toClient(cached);
    let doc: unknown;
    try {
      doc = await this.#fetch(clientId);
    } catch {
      return "The client metadata document could not be fetched.";
    }
    const client = parseCimd(doc, clientId);
    if (typeof client === "string") return client;
    this.#store.run(
      `INSERT INTO oauth_clients (client_id, kind, client_name, redirect_uris, created_ms, fetched_ms) VALUES (?, 'cimd', ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET client_name = excluded.client_name, redirect_uris = excluded.redirect_uris, fetched_ms = excluded.fetched_ms`,
      clientId, client.client_name, JSON.stringify(client.redirect_uris), now, now,
    );
    return client;
  }

  #redirectAllowed(uri: string): boolean {
    const o = this.#cfg.oauth;
    if (o.allowed_redirect_uris.includes(uri)) return true;
    return o.allowed_redirect_prefixes.some((p) => uri.startsWith(p) && CALLBACK_SUFFIX.test(uri.slice(p.length)));
  }

  // Token endpoint -------------------------------------------------------------

  async #token(s: Settings, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = await readForm(req, res);
    if (!form) return;
    if (req.headers.authorization || form.has("client_secret") || form.has("client_assertion")) {
      return tokenError(res, 401, "invalid_client", "only public clients (token_endpoint_auth_method none) are supported");
    }
    const now = this.#clock.now();
    this.#prune(now);
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") return this.#exchangeCode(s, form, res, now);
    if (grantType === "refresh_token") return this.#refresh(s, form, res, now);
    if (!grantType) return tokenError(res, 400, "invalid_request", "grant_type is required");
    tokenError(res, 400, "unsupported_grant_type", "use authorization_code or refresh_token");
  }

  #exchangeCode(s: Settings, form: URLSearchParams, res: ServerResponse, now: number): void {
    const code = form.get("code");
    const clientId = form.get("client_id");
    const redirectUri = form.get("redirect_uri");
    const verifier = form.get("code_verifier");
    const resource = form.get("resource");
    if (!code || !clientId || !redirectUri || !verifier) return tokenError(res, 400, "invalid_request", "code, client_id, redirect_uri and code_verifier are required");
    if (!resource) return tokenError(res, 400, "invalid_request", "resource is required");
    const hash = sha256(code);
    const row = this.#store.get<CodeRow>("SELECT * FROM oauth_codes WHERE code_hash = ?", hash);
    if (!row) return tokenError(res, 400, "invalid_grant", "unknown authorization code");
    if (row.used_ms !== null) {
      // Replay: anything minted from this code may be in the wrong hands.
      this.#revokeFamily(row.family_id, now);
      return tokenError(res, 400, "invalid_grant", "authorization code already used");
    }
    // Burn the code before any other check: a failed attempt (e.g. a guessed verifier) consumes it too.
    this.#store.run("UPDATE oauth_codes SET used_ms = ? WHERE code_hash = ?", now, hash);
    if (row.expires_ms <= now) return tokenError(res, 400, "invalid_grant", "authorization code expired");
    if (row.client_id !== clientId) return tokenError(res, 400, "invalid_grant", "authorization code was issued to another client");
    if (row.redirect_uri !== redirectUri) return tokenError(res, 400, "invalid_grant", "redirect_uri does not match the authorization request");
    if (!PKCE.test(verifier) || !safeEqual(createHash("sha256").update(verifier).digest("base64url"), row.code_challenge)) {
      return tokenError(res, 400, "invalid_grant", "PKCE verification failed");
    }
    if (resource !== row.resource || resource !== s.resource) return tokenError(res, 400, "invalid_target", "unknown resource");
    sendJson(res, 200, this.#issue(row.family_id, row.client_id, row.principal, row.scopes, row.resource, now));
  }

  #refresh(s: Settings, form: URLSearchParams, res: ServerResponse, now: number): void {
    const token = form.get("refresh_token");
    const clientId = form.get("client_id");
    if (!token || !clientId) return tokenError(res, 400, "invalid_request", "refresh_token and client_id are required");
    const hash = sha256(token);
    const row = this.#store.get<TokenRow>("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'", hash);
    if (!row || row.revoked_ms !== null) return tokenError(res, 400, "invalid_grant", "unknown or revoked refresh token");
    if (row.rotated_ms !== null) {
      // A rotated refresh token came back: assume theft and end the whole lineage.
      this.#revokeFamily(row.family_id, now);
      return tokenError(res, 400, "invalid_grant", "refresh token already used");
    }
    if (row.expires_ms <= now) return tokenError(res, 400, "invalid_grant", "refresh token expired");
    if (row.client_id !== clientId) return tokenError(res, 400, "invalid_grant", "refresh token was issued to another client");
    const resource = form.get("resource");
    if ((resource !== null && resource !== row.resource) || row.resource !== s.resource) return tokenError(res, 400, "invalid_target", "unknown resource");
    let scopes = row.scopes;
    const requested = form.get("scope");
    if (requested !== null) {
      const narrowed = parseScopes(requested, row.scopes.split(" "));
      if (!narrowed) return tokenError(res, 400, "invalid_scope", "scope exceeds the original grant");
      scopes = narrowed.join(" ");
    }
    const body = this.#store.tx(() => {
      this.#store.run("UPDATE oauth_tokens SET rotated_ms = ? WHERE token_hash = ? AND rotated_ms IS NULL", now, hash);
      return this.#issue(row.family_id, row.client_id, row.principal, scopes, row.resource, now);
    });
    sendJson(res, 200, body);
  }

  #issue(family: string, clientId: string, principal: string, scopes: string, resource: string, now: number) {
    const o = this.#cfg.oauth;
    const access = secret();
    const refresh = secret();
    const insert = (token: string, kind: "access" | "refresh", ttl: number) =>
      this.#store.run(
        `INSERT INTO oauth_tokens (token_hash, kind, family_id, client_id, principal, scopes, resource, created_ms, expires_ms, rotated_ms, revoked_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        sha256(token), kind, family, clientId, principal, scopes, resource, now, now + ttl,
      );
    this.#store.tx(() => {
      insert(access, "access", o.access_token_ttl_ms);
      insert(refresh, "refresh", o.refresh_token_ttl_ms);
    });
    return { access_token: access, token_type: "Bearer", expires_in: Math.floor(o.access_token_ttl_ms / 1000), refresh_token: refresh, scope: scopes };
  }

  // Registration and revocation ------------------------------------------------

  async #register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (mediaType(req) !== "application/json") return sendJson(res, 415, { error: "invalid_client_metadata", error_description: "use application/json" });
    const text = await readBody(req);
    if (text === null) return tooLarge(res);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return sendJson(res, 400, { error: "invalid_client_metadata", error_description: "body is not JSON" });
    }
    if (!isObject(body)) return sendJson(res, 400, { error: "invalid_client_metadata", error_description: "body must be a JSON object" });
    const bad = (error: string, description: string) => sendJson(res, 400, { error, error_description: description });
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === "string" && this.#redirectAllowed(u))) {
      return bad("invalid_redirect_uri", "every redirect_uri must be on this bridge's allowlist");
    }
    const method = body.token_endpoint_auth_method;
    if (method !== undefined && method !== "none") return bad("invalid_client_metadata", "only token_endpoint_auth_method none is supported");
    const grants = body.grant_types ?? ["authorization_code", "refresh_token"];
    if (!isStringSubset(grants, ["authorization_code", "refresh_token"])) return bad("invalid_client_metadata", "unsupported grant_types");
    const responses = body.response_types ?? ["code"];
    if (!isStringSubset(responses, ["code"])) return bad("invalid_client_metadata", "unsupported response_types");
    const name = body.client_name;
    if (name !== undefined && typeof name !== "string") return bad("invalid_client_metadata", "client_name must be a string");
    const clientName = name ? name.slice(0, 100) : null;

    const now = this.#clock.now();
    const clientId = `dcr_${randomBytes(16).toString("base64url")}`;
    const created = this.#store.tx(() => {
      // Registrations are unauthenticated: reclaim DCR clients that never obtained a token within an hour.
      this.#store.run(
        "DELETE FROM oauth_clients WHERE kind = 'dcr' AND created_ms < ? AND client_id NOT IN (SELECT DISTINCT client_id FROM oauth_tokens)",
        now - 3_600_000,
      );
      const n = this.#store.get<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_clients WHERE kind = 'dcr'")!.n;
      if (n >= this.#cfg.oauth.max_clients) return false;
      this.#store.run(
        "INSERT INTO oauth_clients (client_id, kind, client_name, redirect_uris, created_ms, fetched_ms) VALUES (?, 'dcr', ?, ?, ?, ?)",
        clientId, clientName, JSON.stringify(uris), now, now,
      );
      return true;
    });
    if (!created) return bad("invalid_client_metadata", "client registration limit reached");
    sendJson(res, 201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(now / 1000),
      ...(clientName ? { client_name: clientName } : {}),
      redirect_uris: uris,
      token_endpoint_auth_method: "none",
      grant_types: grants,
      response_types: responses,
    });
  }

  async #revoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = await readForm(req, res);
    if (!form) return;
    const token = form.get("token");
    if (!token) return tokenError(res, 400, "invalid_request", "token is required");
    const row = this.#store.get<TokenRow>("SELECT * FROM oauth_tokens WHERE token_hash = ?", sha256(token));
    const clientId = form.get("client_id");
    // RFC 7009: unknown tokens (and tokens of another client) still get 200.
    if (row && row.revoked_ms === null && (clientId === null || clientId === row.client_id)) {
      const now = this.#clock.now();
      if (row.kind === "refresh") this.#revokeFamily(row.family_id, now);
      else {
        this.#store.run("UPDATE oauth_tokens SET revoked_ms = ? WHERE token_hash = ?", now, row.token_hash);
        this.#afterRevoke(now);
      }
    }
    res.writeHead(200, { "Cache-Control": "no-store", "Content-Length": 0 });
    res.end();
  }

  #revokeFamily(family: string, now: number) {
    this.#store.run("UPDATE oauth_tokens SET revoked_ms = ? WHERE family_id = ? AND revoked_ms IS NULL", now, family);
    this.#afterRevoke(now);
  }

  /** Tells the bridge once the owner has no usable token left, so it can close sessions and subscriptions. */
  #afterRevoke(now: number) {
    if (!this.#store.get(`SELECT 1 FROM oauth_tokens WHERE principal = ? AND ${LIVE}`, this.#cfg.mcp.owner_principal, now)) this.#notifyRevoked();
  }

  #notifyRevoked() {
    try {
      this.#onRevoked?.(this.#cfg.mcp.owner_principal);
    } catch {
      // A failing listener must not undo or hide the revocation.
    }
  }

  #prune(now: number) {
    this.#store.run("DELETE FROM oauth_pending WHERE expires_ms < ?", now - DAY);
    this.#store.run("DELETE FROM oauth_codes WHERE expires_ms < ?", now - DAY);
    this.#store.run("DELETE FROM oauth_tokens WHERE expires_ms < ?", now);
  }
}

function settings(issuer: string, resource: string, mcpPath: string): Settings {
  const strip = (p: string) => p.replace(/\/+$/, "");
  const r = new URL(resource);
  const prmBase = "/.well-known/oauth-protected-resource";
  const issuerPath = strip(new URL(issuer).pathname);
  return {
    issuer,
    resource,
    base: issuerPath,
    prmUrl: `${r.origin}${prmBase}${strip(r.pathname)}`,
    prmPaths: new Set([prmBase, `${prmBase}${strip(mcpPath)}`, `${prmBase}${strip(r.pathname)}`]),
    asPath: `/.well-known/oauth-authorization-server${issuerPath}`,
  };
}

function toClient(row: ClientRow): Client {
  return { client_id: row.client_id, client_name: row.client_name, redirect_uris: JSON.parse(row.redirect_uris) };
}

function parseCimd(doc: unknown, clientId: string): Client | string {
  if (!isObject(doc)) return "The client metadata document is not a JSON object.";
  if (doc.client_id !== clientId) return "The client metadata document's client_id does not match its URL.";
  if ("client_secret" in doc) return "The client metadata document must not contain a client secret.";
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string")) return "The client metadata document lists no redirect_uris.";
  // ChatGPT publishes the plural list (methods it can use) plus a legacy singular preference; this server only accepts "none".
  const plural = doc.token_endpoint_auth_methods_supported;
  const singular = doc.token_endpoint_auth_method;
  const methods = Array.isArray(plural) ? plural : typeof singular === "string" ? [singular] : ["none"];
  if (!methods.includes("none")) return "The client cannot use public-client (none) token endpoint authentication.";
  const name = typeof doc.client_name === "string" ? doc.client_name.slice(0, 100) : null;
  return { client_id: clientId, client_name: name, redirect_uris: uris as string[] };
}

/** Space-separated scope list ⊆ allowed; absent means all allowed. Null when invalid. */
function parseScopes(raw: string | null, allowed: string[]): string[] | null {
  if (raw === null || raw.trim() === "") return [...allowed];
  const scopes = [...new Set(raw.split(" ").filter(Boolean))];
  return scopes.every((x) => allowed.includes(x)) ? scopes : null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStringSubset(v: unknown, allowed: string[]): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string" && allowed.includes(x));
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function withParams(base: string, params: Record<string, string | null>): string {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.href;
}

// HTTP helpers -----------------------------------------------------------------

const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function sendHtml(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, { ...HTML_HEADERS, "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function redirect(res: ServerResponse, location: string) {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Length": 0 });
  res.end();
}

function tokenError(res: ServerResponse, status: number, error: string, description: string) {
  sendJson(res, status, { error, error_description: description });
}

function tooLarge(res: ServerResponse) {
  res.setHeader("Connection", "close");
  sendJson(res, 413, { error: "invalid_request", error_description: `body exceeds ${MAX_BODY} bytes` });
}

function mediaType(req: IncomingMessage): string {
  return (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
}

/** Reads at most MAX_BODY bytes; null when larger (the rest is drained and discarded). */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"]) > MAX_BODY) {
      req.resume();
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY) {
        done = true;
        chunks.length = 0;
        resolve(null);
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!done) resolve(Buffer.concat(chunks).toString("utf8"));
      done = true;
    });
    req.on("error", (e) => {
      if (!done) reject(e);
      done = true;
    });
  });
}

/** Parses an x-www-form-urlencoded body, answering 415/413/400 itself when it returns null. */
async function readForm(req: IncomingMessage, res: ServerResponse): Promise<URLSearchParams | null> {
  if (mediaType(req) !== "application/x-www-form-urlencoded") {
    sendJson(res, 415, { error: "invalid_request", error_description: "use application/x-www-form-urlencoded" });
    return null;
  }
  const text = await readBody(req);
  if (text === null) {
    tooLarge(res);
    return null;
  }
  const form = new URLSearchParams(text);
  for (const k of new Set(form.keys())) {
    if (form.getAll(k).length > 1) {
      tokenError(res, 400, "invalid_request", `parameter ${k} repeated`);
      return null;
    }
  }
  return form;
}
