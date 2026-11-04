import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import type { Core } from "./core.ts";
import { ObservationBody } from "./ingest/schema.ts";
import type { McpHttpHandler } from "@modelcontextprotocol/server";

// Three listeners, all bound to loopback:
//   ingest  – observer → bridge only (static ingest secret, custom header, no browser origins)
//   public  – MCP with OAuth access tokens + the OAuth AS routes; the tunnel/HTTPS proxy targets this one
//   local   – MCP with static local tokens for tests/Inspector; never tunneled
// Nothing administrative is reachable over HTTP; the CLI works on the database directly.

export type OAuthLike = {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  verifyAccessToken(token: string): { principal: string; client_id: string; scopes: string[]; expires_ms: number } | null;
  challenge(error?: "invalid_token" | "insufficient_scope"): string;
};

type McpHandler = McpHttpHandler;

export const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");

export function constantTimeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  res.end(body === null ? "" : JSON.stringify(body));
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const declared = Number(req.headers["content-length"] ?? "0");
  if (declared > max) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function bearer(req: IncomingMessage): string | null {
  const m = /^Bearer ([A-Za-z0-9._~+/=-]{16,512})$/.exec(req.headers.authorization ?? "");
  return m ? m[1]! : null;
}

/** Host header must name an allowed host (any port), defeating DNS rebinding against loopback. */
export function hostAllowed(req: IncomingMessage, allowed: string[]): boolean {
  const host = req.headers.host;
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return allowed.some((a) => a.toLowerCase() === name.toLowerCase());
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

/** `onReject` receives the first failing field path (an identifier, never a value) for the metadata log. */
export function ingestListener(core: Core, ingestToken: () => string | null, onReject: (path: string) => void = () => {}): Server {
  return createServer(async (req, res) => {
    try {
      if (req.url !== "/v1/observations") return send(res, 404, { error: "not_found" });
      if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
      if (!hostAllowed(req, LOOPBACK_HOSTS) || req.headers.origin !== undefined) return send(res, 403, { error: "forbidden_origin" });
      if (req.headers["x-tern-dot-observer"] !== "1") return send(res, 403, { error: "missing_observer_header" });
      const expected = ingestToken();
      const presented = bearer(req);
      if (!expected || !presented || !constantTimeEqualHex(sha256hex(presented), sha256hex(expected))) return send(res, 401, { error: "unauthorized" });
      if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return send(res, 415, { error: "unsupported_media_type" });
      const raw = await readBody(req, core.config.ingest.max_body_bytes);
      if (!raw) return send(res, 413, { error: "too_large" });
      let json: unknown;
      try {
        json = JSON.parse(raw.toString("utf8"));
      } catch {
        return send(res, 400, { error: "invalid_json" });
      }
      const parsed = ObservationBody.safeParse(json);
      if (!parsed.success) {
        const paths = parsed.error.issues.slice(0, 5).map((i) => i.path.join("."));
        onReject(`${paths[0] ?? "body"}:${parsed.error.issues[0]?.code ?? "invalid"}`);
        return send(res, 400, { error: "invalid_observation", paths });
      }
      // 200 only after the transaction committed: the observation is durable.
      return send(res, 200, core.ingest.ingest(parsed.data));
    } catch {
      return send(res, 503, { error: "not_durably_accepted" });
    }
  });
}

async function toWebRequest(req: IncomingMessage, body: Buffer | null): Promise<Request> {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  return new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
    method: req.method,
    headers,
    body: body && req.method !== "GET" && req.method !== "HEAD" ? new Uint8Array(body) : undefined,
  });
}

async function serveMcp(handler: McpHandler, req: IncomingMessage, res: ServerResponse, principal: string, via: string, clientId: string, token: string) {
  const raw = await readBody(req, 1_048_576);
  if (!raw) return send(res, 413, { error: "too_large" });
  const response = await handler.fetch(await toWebRequest(req, raw), {
    authInfo: { token: sha256hex(token).slice(0, 16), clientId, scopes: [], extra: { principal, via, client_id: clientId } },
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => {
    headers[k] = v;
  });
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

export function publicListener(core: Core, mcp: McpHandler, oauth: OAuthLike | null): Server {
  const path = core.config.mcp.path;
  return createServer(async (req, res) => {
    try {
      if (!hostAllowed(req, core.config.mcp.allowed_hosts)) return send(res, 421, { error: "misdirected_request" });
      const url = new URL(req.url ?? "/", "http://placeholder");
      if (oauth && (await oauth.handle(req, res, url))) return;
      if (url.pathname !== path) return send(res, 404, { error: "not_found" });
      // Server-to-server MCP traffic carries no browser Origin; refuse cross-site browser requests.
      if (req.headers.origin !== undefined) return send(res, 403, { error: "forbidden_origin" });
      const token = bearer(req);
      const grant = token && oauth ? oauth.verifyAccessToken(token) : null;
      if (!grant || !token) {
        const challenge = oauth ? oauth.challenge(token ? "invalid_token" : undefined) : 'Bearer error="invalid_token"';
        return send(res, 401, { error: "unauthorized" }, { "www-authenticate": challenge });
      }
      return await serveMcp(mcp, req, res, grant.principal, "oauth", grant.client_id, token);
    } catch {
      if (!res.headersSent) send(res, 500, { error: "internal_error" });
    }
  });
}

const LocalTokens = z.object({ tokens: z.array(z.object({ id: z.string().max(64), principal: z.string().max(64), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict()).max(50) }).strict();
export type LocalTokens = z.infer<typeof LocalTokens>;
export const parseLocalTokens = (text: string): LocalTokens => LocalTokens.parse(JSON.parse(text));

export function localListener(core: Core, mcp: McpHandler, tokens: () => LocalTokens): Server {
  return createServer(async (req, res) => {
    try {
      if (!hostAllowed(req, LOOPBACK_HOSTS) || req.headers.origin !== undefined) return send(res, 403, { error: "forbidden_origin" });
      // A forwarded request did not originate on this machine's loopback client side.
      if (req.headers["x-forwarded-for"] !== undefined || req.headers.forwarded !== undefined) return send(res, 403, { error: "forwarded_refused" });
      const url = new URL(req.url ?? "/", "http://placeholder");
      if (url.pathname !== core.config.mcp.path) return send(res, 404, { error: "not_found" });
      const token = bearer(req);
      const hash = token ? sha256hex(token) : "";
      const match = token ? tokens().tokens.find((t) => constantTimeEqualHex(t.sha256, hash)) : undefined;
      if (!match || !token) return send(res, 401, { error: "unauthorized" }, { "www-authenticate": 'Bearer realm="tern-dot-local"' });
      return await serveMcp(mcp, req, res, match.principal, "local_token", "local", token);
    } catch {
      if (!res.headersSent) send(res, 500, { error: "internal_error" });
    }
  });
}
