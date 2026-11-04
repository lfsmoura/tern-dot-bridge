import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { after, describe, it } from "node:test";
import { at, type TestBridge, testBridge } from "./bridge-harness.ts";

// The path ChatGPT uses: public listener, Host = the public hostname, OAuth
// access token from DCR + PKCE + human approval through the CLI-side approve().

const HOST = "bridge.example.test";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";

function call(port: number, method: string, path: string, headers: Record<string, string>, body?: string) {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>();
  const req = request({ host: "127.0.0.1", port, method, path, headers: { host: HOST, ...headers } }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
  });
  req.on("error", reject);
  req.end(body);
  return promise;
}

const opened: TestBridge[] = [];
after(async () => {
  for (const b of opened) await b.close();
});

describe("OAuth-protected public MCP endpoint", () => {
  it("challenges, then serves tools to an approved owner token, and refuses after revocation", async () => {
    const b = await testBridge({
      oauth: { enabled: true, issuer: `https://${HOST}`, resource: `https://${HOST}/mcp` },
      mcp: { port: 0, allowed_hosts: [HOST] },
    });
    opened.push(b);
    const port = b.ports.mcp;
    const mcpBody = (method: string, params: Record<string, unknown> = {}) =>
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } });
    const mcpHeaders = (method: string, token?: string) => ({
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    });

    const unauth = await call(port, "POST", "/mcp", mcpHeaders("tools/list"), mcpBody("tools/list"));
    assert.equal(unauth.status, 401);
    assert.match(String(unauth.headers["www-authenticate"]), /resource_metadata="https:\/\/bridge\.example\.test\/\.well-known\/oauth-protected-resource/);

    const prm = JSON.parse((await call(port, "GET", "/.well-known/oauth-protected-resource/mcp", {})).body);
    assert.equal(prm.resource, `https://${HOST}/mcp`);

    const reg = JSON.parse((await call(port, "POST", "/oauth/register", { "content-type": "application/json" }, JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", client_name: "ChatGPT" }))).body);
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, state: "st", code_challenge: challenge, code_challenge_method: "S256", resource: `https://${HOST}/mcp` });
    const page = await call(port, "GET", `/oauth/authorize?${q}`, {});
    assert.equal(page.status, 200);
    const pending = b.oauth.listPending();
    assert.equal(pending.length, 1);
    assert.equal(b.oauth.approve(pending[0]!.code), true);
    const statusPath = /\/oauth\/authorize\/status\?request=[A-Za-z0-9_-]+/.exec(page.body)![0];
    const redirect = await call(port, "GET", statusPath, {});
    assert.equal(redirect.status, 302);
    const loc = new URL(String(redirect.headers.location));
    assert.equal(loc.searchParams.get("iss"), `https://${HOST}`);
    const form = new URLSearchParams({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: `https://${HOST}/mcp` });
    const tok = JSON.parse((await call(port, "POST", "/oauth/token", { "content-type": "application/x-www-form-urlencoded" }, form.toString())).body);
    assert.ok(tok.access_token);

    const list = await call(port, "POST", "/mcp", mcpHeaders("tools/list", tok.access_token), mcpBody("tools/list"));
    assert.equal(list.status, 200);
    assert.equal((at(JSON.parse(list.body), "result.tools") as unknown[]).length, 5);
    const subscribe = await call(
      port,
      "POST",
      "/mcp",
      mcpHeaders("events/subscribe", tok.access_token),
      mcpBody("events/subscribe", {
        name: "tern.updates",
        arguments: { types: ["tern.session.failed"] },
        delivery: { mode: "webhook", url: b.receiver.url, secret: b.receiver.secret },
        cursor: null,
      }),
    );
    assert.equal(subscribe.status, 200);
    assert.equal(b.store.allSubscriptions()[0]!.client_id, reg.client_id);

    const browser = await call(port, "POST", "/mcp", { ...mcpHeaders("tools/list", tok.access_token), origin: "https://evil.example" }, mcpBody("tools/list"));
    assert.equal(browser.status, 403, "cross-site browser requests are refused");
    const rebinding = await new Promise<number>((resolve) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: { ...mcpHeaders("tools/list", tok.access_token), host: "attacker.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end(mcpBody("tools/list"));
    });
    assert.equal(rebinding, 421);

    b.oauth.revokeAll();
    const revoked = await call(port, "POST", "/mcp", mcpHeaders("tools/list", tok.access_token), mcpBody("tools/list"));
    assert.equal(revoked.status, 401);
    assert.match(String(revoked.headers["www-authenticate"]), /invalid_token/);
  });
});
