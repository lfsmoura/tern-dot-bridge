import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import { FakeClock } from "../src/clock.ts";
import { type Config, ConfigSchema } from "../src/config.ts";
import { OAuthServer } from "../src/oauth/server.ts";
import { Store } from "../src/store/db.ts";

const ISSUER = "https://bridge.example.test";
const RESOURCE = "https://bridge.example.test/mcp";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const CIMD_ID = "https://chatgpt.com/oauth/client.json";
const VERIFIER = "v".repeat(20) + "-verifier-0123456789abcdefghijkl";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

function makeConfig(oauth: Record<string, unknown> = {}): Config {
  return ConfigSchema.parse({ oauth: { enabled: true, issuer: ISSUER, resource: RESOURCE, ...oauth } });
}

let server: Server;
let base = "";
let oauth: OAuthServer;
let store: Store;
let clock: FakeClock;
let config: Config;
let fetched: string[];
let cimdDoc: (url: string) => unknown;
let revoked: string[];

function setup(oauthOverrides: Record<string, unknown> = {}) {
  store = new Store(":memory:");
  clock = new FakeClock();
  config = makeConfig(oauthOverrides);
  fetched = [];
  revoked = [];
  cimdDoc = (url) => ({ client_id: url, client_name: "ChatGPT", redirect_uris: [REDIRECT], token_endpoint_auth_methods_supported: ["none", "private_key_jwt"], token_endpoint_auth_method: "private_key_jwt" });
  oauth = new OAuthServer({
    store,
    config,
    clock,
    fetchClientMetadata: async (url) => {
      fetched.push(url);
      return cimdDoc(url);
    },
    onRevoked: (p) => revoked.push(p),
  });
}

before(async () => {
  server = createServer(async (req, res) => {
    const handled = await oauth.handle(req, res, new URL(req.url ?? "/", "http://127.0.0.1"));
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
beforeEach(() => setup());

const get = (path: string) => fetch(base + path, { redirect: "manual" });
const postForm = (path: string, form: Record<string, string>) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
const postJson = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function body(res: Response): Promise<Record<string, unknown>> {
  const v: unknown = await res.json();
  assert.ok(typeof v === "object" && v !== null && !Array.isArray(v));
  return v as Record<string, unknown>;
}

function pair(t: Record<string, unknown>) {
  assert.equal(typeof t.access_token, "string");
  assert.equal(typeof t.refresh_token, "string");
  return { access_token: String(t.access_token), refresh_token: String(t.refresh_token) };
}

function authorizeQuery(over: Record<string, string | null> = {}): string {
  const p: Record<string, string | null> = {
    response_type: "code",
    client_id: CIMD_ID,
    redirect_uri: REDIRECT,
    state: "st-1",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    resource: RESOURCE,
    scope: "tern.read",
    ...over,
  };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v !== null) q.set(k, v);
  return `/oauth/authorize?${q}`;
}

/** Starts an authorization; returns the status path and the human code. */
async function startAuthorize(over: Record<string, string | null> = {}) {
  const res = await get(authorizeQuery(over));
  assert.equal(res.status, 200);
  const html = await res.text();
  const status = /http-equiv="refresh" content="3;url=([^"]+)"/.exec(html)?.[1]?.replaceAll("&#38;", "&");
  assert.ok(status, "meta refresh to status page");
  const code = oauth.listPending().at(-1)!.code;
  assert.ok(html.includes(`tern-dot-bridge oauth approve ${code}`));
  return { status, code, html, res };
}

async function authCode(over: Record<string, string | null> = {}): Promise<string> {
  const { status, code } = await startAuthorize(over);
  assert.equal(oauth.approve(code), true);
  const res = await get(status);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("location")!);
  return loc.searchParams.get("code")!;
}

function exchange(code: string, over: Record<string, string> = {}) {
  return postForm("/oauth/token", { grant_type: "authorization_code", code, client_id: CIMD_ID, redirect_uri: REDIRECT, code_verifier: VERIFIER, resource: RESOURCE, ...over });
}

function refresh(token: string, over: Record<string, string> = {}) {
  return postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: token, client_id: CIMD_ID, resource: RESOURCE, ...over });
}

async function tokens(): Promise<{ access_token: string; refresh_token: string }> {
  const res = await exchange(await authCode());
  assert.equal(res.status, 200);
  return pair(await body(res));
}

describe("metadata", () => {
  test("protected resource metadata at root and path-inserted URL", async () => {
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await get(p);
      assert.equal(res.status, 200);
      const doc = await body(res);
      assert.equal(doc.resource, RESOURCE);
      assert.deepEqual(doc.authorization_servers, [ISSUER]);
      assert.deepEqual(doc.scopes_supported, ["tern.read"]);
    }
  });

  test("authorization server metadata", async () => {
    const res = await get("/.well-known/oauth-authorization-server");
    const doc = await body(res);
    assert.equal(doc.issuer, ISSUER);
    assert.equal(doc.authorization_endpoint, `${ISSUER}/oauth/authorize`);
    assert.equal(doc.token_endpoint, `${ISSUER}/oauth/token`);
    assert.equal(doc.registration_endpoint, `${ISSUER}/oauth/register`);
    assert.equal(doc.revocation_endpoint, `${ISSUER}/oauth/revoke`);
    assert.deepEqual(doc.response_types_supported, ["code"]);
    assert.deepEqual(doc.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.deepEqual(doc.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(doc.token_endpoint_auth_methods_supported, ["none"]);
    assert.equal(doc.authorization_response_iss_parameter_supported, true);
    assert.equal(doc.client_id_metadata_document_supported, true);
  });

  test("unknown paths fall through, wrong methods get 405", async () => {
    assert.equal((await get("/mcp")).status, 404);
    const r = await postJson("/.well-known/oauth-authorization-server", {});
    assert.equal(r.status, 405);
    assert.equal(r.headers.get("allow"), "GET");
    assert.equal((await get("/oauth/token")).status, 405);
  });

  test("challenge header", () => {
    const meta = `resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`;
    assert.equal(oauth.challenge(), `Bearer ${meta}, scope="tern.read"`);
    assert.equal(oauth.challenge("invalid_token"), `Bearer ${meta}, scope="tern.read", error="invalid_token"`);
  });

  test("disabled config handles nothing", async () => {
    const off = new OAuthServer({ store, config: ConfigSchema.parse({}), clock, fetchClientMetadata: async () => ({}) });
    oauth = off;
    assert.equal((await get("/.well-known/oauth-authorization-server")).status, 404);
    assert.equal(off.verifyAccessToken("x"), null);
  });
});

describe("dynamic client registration", () => {
  test("registers allowlisted redirect URIs only", async () => {
    const ok = await postJson("/oauth/register", { client_name: "ChatGPT", redirect_uris: [REDIRECT, "https://chatgpt.com/connector/oauth/abc123"] });
    assert.equal(ok.status, 201);
    const doc = await body(ok);
    assert.match(String(doc.client_id), /^dcr_/);
    assert.equal(doc.token_endpoint_auth_method, "none");
    assert.deepEqual(doc.response_types, ["code"]);
    assert.equal(typeof doc.client_id_issued_at, "number");

    for (const uris of [["https://evil.example/cb"], ["https://chatgpt.com/connector/oauth/a?x=1"], ["https://chatgpt.com/connector/oauth/"], []]) {
      const bad = await postJson("/oauth/register", { redirect_uris: uris });
      assert.equal(bad.status, 400, JSON.stringify(uris));
      assert.equal((await body(bad)).error, "invalid_redirect_uri");
    }
    const secretClient = await postJson("/oauth/register", { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" });
    assert.equal((await body(secretClient)).error, "invalid_client_metadata");
  });

  test("DCR client can authorize", async () => {
    const doc = await body(await postJson("/oauth/register", { redirect_uris: [REDIRECT] }));
    const { code } = await startAuthorize({ client_id: String(doc.client_id) });
    assert.equal(oauth.listPending()[0]!.client_id, doc.client_id);
    assert.ok(code);
    assert.deepEqual(fetched, []);
  });

  test("rejects wrong content type, oversized bodies, and too many clients", async () => {
    const wrongType = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    assert.equal(wrongType.status, 415);
    const big = await postJson("/oauth/register", { redirect_uris: [REDIRECT], pad: "x".repeat(20_000) });
    assert.equal(big.status, 413);
    setup({ max_clients: 2 });
    for (let i = 0; i < 2; i++) assert.equal((await postJson("/oauth/register", { redirect_uris: [REDIRECT] })).status, 201);
    assert.equal((await postJson("/oauth/register", { redirect_uris: [REDIRECT] })).status, 400);
  });
});

describe("client ID metadata documents", () => {
  test("fetches, validates, and caches for an hour", async () => {
    await startAuthorize();
    await startAuthorize();
    assert.deepEqual(fetched, [CIMD_ID]);
    assert.equal(oauth.listPending()[0]!.client_name, "ChatGPT");
    clock.advance(60 * 60_000 + 1);
    await startAuthorize();
    assert.equal(fetched.length, 2);
  });

  test("refuses hosts outside cimd_allowed_hosts without fetching", async () => {
    const res = await get(authorizeQuery({ client_id: "https://evil.example/oauth/client.json" }));
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("location"), null);
    assert.deepEqual(fetched, []);
  });

  test("refuses a document whose client_id differs from its URL", async () => {
    cimdDoc = () => ({ client_id: "https://chatgpt.com/oauth/other.json", redirect_uris: [REDIRECT] });
    const res = await get(authorizeQuery());
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("location"), null);
    assert.match(await res.text(), /does not match/);
  });

  test("refuses documents that cannot use public-client auth, and failed fetches", async () => {
    cimdDoc = (url) => ({ client_id: url, redirect_uris: [REDIRECT], token_endpoint_auth_methods_supported: ["private_key_jwt"] });
    assert.equal((await get(authorizeQuery())).status, 400);
    cimdDoc = () => {
      throw new Error("network");
    };
    assert.equal((await get(authorizeQuery())).status, 400);
  });
});

describe("authorize validation", () => {
  test("bad client or redirect_uri shows an error page and never redirects", async () => {
    const refused: Array<Record<string, string | null>> = [
      { redirect_uri: "https://evil.example/cb" },
      { redirect_uri: "https://chatgpt.com/connector/oauth/abc" }, // allowlisted but not in the client document
      { redirect_uri: null },
      { client_id: "dcr_unknown" },
      { client_id: null },
    ];
    for (const over of refused) {
      const res = await get(authorizeQuery(over));
      assert.equal(res.status, 400, JSON.stringify(over));
      assert.equal(res.headers.get("location"), null);
      assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    }
    // In the client document but not on the bridge allowlist.
    cimdDoc = (url) => ({ client_id: url, redirect_uris: ["https://elsewhere.example/cb"] });
    const res = await get(authorizeQuery({ redirect_uri: "https://elsewhere.example/cb" }));
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("location"), null);
    assert.deepEqual(oauth.listPending(), []);
  });

  test("protocol errors redirect with error, state and iss", async () => {
    const cases: Array<[Record<string, string | null>, string]> = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: null }, "invalid_request"],
      [{ code_challenge: null }, "invalid_request"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
      [{ resource: null }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ scope: "tern.read tern.write" }, "invalid_scope"],
    ];
    for (const [over, error] of cases) {
      const res = await get(authorizeQuery(over));
      assert.equal(res.status, 302, JSON.stringify(over));
      const loc = new URL(res.headers.get("location")!);
      assert.equal(`${loc.origin}${loc.pathname}`, REDIRECT);
      assert.equal(loc.searchParams.get("error"), error);
      assert.equal(loc.searchParams.get("state"), "st-1");
      assert.equal(loc.searchParams.get("iss"), ISSUER);
    }
    assert.deepEqual(oauth.listPending(), []);
  });

  test("caps pending requests per client so one client cannot lock the owner out", async () => {
    for (let i = 0; i < 3; i++) await startAuthorize();
    const res = await get(authorizeQuery());
    assert.equal(res.status, 302);
    assert.equal(new URL(res.headers.get("location")!).searchParams.get("error"), "temporarily_unavailable");
  });
});

describe("human approval", () => {
  test("pending page is escaped and locked down", async () => {
    cimdDoc = (url) => ({ client_id: url, client_name: `<script>alert(1)</script>`, redirect_uris: [REDIRECT] });
    const { html, res, code } = await startAuthorize();
    assert.ok(!html.includes("<script>"));
    assert.ok(html.includes("&#60;script&#62;"));
    assert.match(code, /^[A-HJKMNP-Z2-9]{8}$/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  test("pending → approve → redirect with code, state and iss, exactly once", async () => {
    const { status, code } = await startAuthorize();
    const waiting = await get(status);
    assert.equal(waiting.status, 200);
    assert.ok((await waiting.text()).includes(code));
    assert.equal(oauth.approve(code.toLowerCase()), true);
    assert.equal(oauth.approve(code), false);
    assert.deepEqual(oauth.listPending(), []);
    const res = await get(status);
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get("location")!);
    assert.equal(`${loc.origin}${loc.pathname}`, REDIRECT);
    assert.match(loc.searchParams.get("code")!, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(loc.searchParams.get("state"), "st-1");
    assert.equal(loc.searchParams.get("iss"), ISSUER);
    const again = await get(status);
    assert.equal(again.status, 410);
    assert.equal(again.headers.get("location"), null);
  });

  test("deny → access_denied redirect with state and iss", async () => {
    const { status, code } = await startAuthorize();
    assert.equal(oauth.deny(code), true);
    const loc = new URL((await get(status)).headers.get("location")!);
    assert.equal(loc.searchParams.get("error"), "access_denied");
    assert.equal(loc.searchParams.get("state"), "st-1");
    assert.equal(loc.searchParams.get("iss"), ISSUER);
    assert.equal(loc.searchParams.get("code"), null);
  });

  test("expired requests cannot be approved and redirect with access_denied", async () => {
    const { status, code } = await startAuthorize();
    clock.advance(config.oauth.pending_ttl_ms + 1);
    assert.deepEqual(oauth.listPending(), []);
    assert.equal(oauth.approve(code), false);
    const res = await get(status);
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get("location")!);
    assert.equal(loc.searchParams.get("error"), "access_denied");
    assert.equal(loc.searchParams.get("iss"), ISSUER);
  });

  test("approved but never collected before expiry also ends in access_denied", async () => {
    const { status, code } = await startAuthorize();
    oauth.approve(code);
    clock.advance(config.oauth.pending_ttl_ms + 1);
    const loc = new URL((await get(status)).headers.get("location")!);
    assert.equal(loc.searchParams.get("error"), "access_denied");
  });

  test("unknown status request", async () => {
    assert.equal((await get("/oauth/authorize/status?request=nope")).status, 404);
  });

  test("approval state lives in the database (separate process)", async () => {
    const { status, code } = await startAuthorize();
    const cli = new OAuthServer({ store, config, clock, fetchClientMetadata: async () => ({}) });
    assert.equal(cli.listPending()[0]!.code, code);
    assert.equal(cli.approve(code), true);
    assert.equal((await get(status)).status, 302);
  });
});

describe("token endpoint", () => {
  test("authorization code exchange", async () => {
    const res = await exchange(await authCode());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const tok = await body(res);
    assert.equal(tok.token_type, "Bearer");
    assert.equal(tok.expires_in, 3600);
    assert.equal(tok.scope, "tern.read");
    assert.match(String(tok.access_token), /^[A-Za-z0-9_-]{43}$/);
    assert.match(String(tok.refresh_token), /^[A-Za-z0-9_-]{43}$/);
    const grant = oauth.verifyAccessToken(String(tok.access_token));
    assert.deepEqual(grant, { principal: "owner", client_id: CIMD_ID, scopes: ["tern.read"], expires_ms: clock.now() + 3_600_000 });
    assert.equal(oauth.verifyAccessToken(String(tok.refresh_token)), null);
    assert.deepEqual(oauth.listGrants().map((g) => g.kind), ["access", "refresh"]);
    // Only hashes are stored.
    const rows = store.all<{ token_hash: string }>("SELECT token_hash FROM oauth_tokens");
    assert.ok(rows.every((r) => r.token_hash !== tok.access_token && r.token_hash !== tok.refresh_token));
  });

  test("wrong verifier fails and burns the code", async () => {
    const code = await authCode();
    const bad = await exchange(code, { code_verifier: "w".repeat(43) });
    assert.equal(bad.status, 400);
    assert.equal((await body(bad)).error, "invalid_grant");
    assert.equal((await body(await exchange(code))).error, "invalid_grant");
  });

  test("mismatched client, redirect_uri, resource and expired codes", async () => {
    assert.equal((await body(await exchange(await authCode(), { client_id: "dcr_x" }))).error, "invalid_grant");
    assert.equal((await body(await exchange(await authCode(), { redirect_uri: "https://chatgpt.com/connector/oauth/x" }))).error, "invalid_grant");
    assert.equal((await body(await exchange(await authCode(), { resource: "https://other.example/mcp" }))).error, "invalid_target");
    const code = await authCode();
    clock.advance(config.oauth.code_ttl_ms + 1);
    assert.equal((await body(await exchange(code))).error, "invalid_grant");
  });

  test("code reuse revokes tokens issued from it", async () => {
    const code = await authCode();
    const first = pair(await body(await exchange(code)));
    assert.ok(oauth.verifyAccessToken(first.access_token));
    const replay = await exchange(code);
    assert.equal((await body(replay)).error, "invalid_grant");
    assert.equal(oauth.verifyAccessToken(first.access_token), null);
    assert.equal((await refresh(first.refresh_token)).status, 400);
    assert.deepEqual(revoked, ["owner"]);
  });

  test("refresh rotation; reuse of an old refresh token revokes the family", async () => {
    const t1 = await tokens();
    const r2 = await refresh(t1.refresh_token);
    assert.equal(r2.status, 200);
    const t2 = pair(await body(r2));
    assert.notEqual(t2.refresh_token, t1.refresh_token);
    assert.ok(oauth.verifyAccessToken(t2.access_token));
    const reuse = await refresh(t1.refresh_token);
    assert.equal((await body(reuse)).error, "invalid_grant");
    assert.equal(oauth.verifyAccessToken(t1.access_token), null);
    assert.equal(oauth.verifyAccessToken(t2.access_token), null);
    assert.equal((await refresh(t2.refresh_token)).status, 400);
    assert.deepEqual(revoked, ["owner"]);
  });

  test("refresh checks resource and client", async () => {
    const t = await tokens();
    assert.equal((await body(await refresh(t.refresh_token, { resource: "https://x.example/mcp" }))).error, "invalid_target");
    assert.equal((await body(await refresh(t.refresh_token, { client_id: "dcr_other" }))).error, "invalid_grant");
    const noResource = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CIMD_ID });
    assert.equal(noResource.status, 200);
  });

  test("request format errors", async () => {
    assert.equal((await body(await postForm("/oauth/token", { grant_type: "password" }))).error, "unsupported_grant_type");
    assert.equal((await body(await postForm("/oauth/token", {}))).error, "invalid_request");
    const secretAuth = await postForm("/oauth/token", { grant_type: "authorization_code", code: "x", client_id: CIMD_ID, client_secret: "s" });
    assert.equal(secretAuth.status, 401);
    assert.equal((await body(secretAuth)).error, "invalid_client");
    const json = await postJson("/oauth/token", { grant_type: "authorization_code" });
    assert.equal(json.status, 415);
    const big = await postForm("/oauth/token", { grant_type: "authorization_code", pad: "x".repeat(20_000) });
    assert.equal(big.status, 413);
    const dup = await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=a&grant_type=b" });
    assert.equal((await body(dup)).error, "invalid_request");
  });
});

describe("access token verification and revocation", () => {
  test("access tokens expire", async () => {
    const t = await tokens();
    clock.advance(config.oauth.access_token_ttl_ms - 1);
    assert.ok(oauth.verifyAccessToken(t.access_token));
    clock.advance(1);
    assert.equal(oauth.verifyAccessToken(t.access_token), null);
  });

  test("tokens are bound to the configured resource", async () => {
    const t = await tokens();
    const moved = new OAuthServer({
      store,
      config: makeConfig({ resource: "https://bridge.example.test/other" }),
      clock,
      fetchClientMetadata: async () => ({}),
    });
    assert.equal(moved.verifyAccessToken(t.access_token), null);
    assert.ok(oauth.verifyAccessToken(t.access_token));
    assert.equal(oauth.verifyAccessToken("not-a-token"), null);
  });

  test("revokeAll revokes everything and calls onRevoked", async () => {
    const a = await tokens();
    const b = await tokens();
    const { status, code } = await startAuthorize();
    oauth.approve(code);
    assert.equal(oauth.revokeAll(), 4);
    assert.deepEqual(revoked, ["owner"]);
    assert.equal(oauth.verifyAccessToken(a.access_token), null);
    assert.equal(oauth.verifyAccessToken(b.access_token), null);
    assert.deepEqual(oauth.listGrants(), []);
    assert.equal((await refresh(a.refresh_token)).status, 400);
    // The approved-but-uncollected request no longer yields a code.
    const loc = new URL((await get(status)).headers.get("location")!);
    assert.equal(loc.searchParams.get("error"), "access_denied");
  });

  test("RFC 7009 revocation endpoint", async () => {
    const a = await tokens();
    const b = await tokens();
    assert.equal((await postForm("/oauth/revoke", { token: a.access_token })).status, 200);
    assert.equal(oauth.verifyAccessToken(a.access_token), null);
    assert.ok(oauth.verifyAccessToken(b.access_token));
    assert.deepEqual(revoked, []);
    assert.equal((await postForm("/oauth/revoke", { token: "unknown" })).status, 200);
    // Another client's token is left alone.
    assert.equal((await postForm("/oauth/revoke", { token: b.refresh_token, client_id: "dcr_other" })).status, 200);
    assert.ok(oauth.verifyAccessToken(b.access_token));
    // Revoking a refresh token ends its family; with nothing left, the owner is reported revoked.
    assert.equal((await postForm("/oauth/revoke", { token: b.refresh_token })).status, 200);
    assert.equal(oauth.verifyAccessToken(b.access_token), null);
    assert.equal((await postForm("/oauth/revoke", { token: a.refresh_token })).status, 200);
    assert.deepEqual(revoked, ["owner"]);
  });
});
