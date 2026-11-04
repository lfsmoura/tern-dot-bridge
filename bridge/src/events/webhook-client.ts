import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { Webhook } from "standardwebhooks";

// Outbound callbacks only. Not a general fetcher: https only, no userinfo,
// every resolved address must be globally routable (checked at connect time,
// then the socket connects to that exact address while TLS verifies the
// original hostname), redirects are never followed, bodies are bounded.

export type ErrorCategory = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed" | "blocked_destination" | "invalid_url";

export type PostResult =
  | { ok: true; status: number; body: string; retryAfterMs: number | null }
  | { ok: false; status: number | null; category: ErrorCategory; retryAfterMs: number | null };

export type Resolver = (host: string) => Promise<Array<{ address: string; family: number }>>;

const BLOCKED = new BlockList();
// IANA IPv4/IPv6 special-purpose registries (non-globally-reachable entries).
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4], ["255.255.255.255", 32],
] as const) BLOCKED.addSubnet(net, prefix, "ipv4");
// ::ffff:0:0/96 is deliberately absent: BlockList matches it against every IPv4
// address. IPv4-mapped IPv6 is unwrapped and checked as IPv4 in isPublicAddress.
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) BLOCKED.addSubnet(net, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return isPublicAddress(mapped[1]!);
  }
  return !BLOCKED.check(address, family === 4 ? "ipv4" : "ipv6");
}

export type ClientOptions = { timeoutMs: number; allowInsecure: boolean; resolver?: Resolver };

const defaultResolver: Resolver = (host) => lookup(host, { all: true, verbatim: true });

export function validateCallbackUrl(raw: string, allowInsecure: boolean): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:")) return null;
  if (raw.length > 2048) return null;
  return url;
}

async function resolveSafe(url: URL, opts: ClientOptions): Promise<{ address: string; family: number } | ErrorCategory> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = isIP(host);
  const addrs = literal ? [{ address: host, family: literal }] : await (opts.resolver ?? defaultResolver)(host).catch(() => null);
  if (!addrs || addrs.length === 0) return "connection_refused";
  if (!opts.allowInsecure && addrs.some((a) => !isPublicAddress(a.address))) return "blocked_destination";
  return addrs[0]!;
}

function retryAfter(h: string | string[] | undefined): number | null {
  const v = Array.isArray(h) ? h[0] : h;
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s)) return Math.min(Math.max(s, 0), 3600) * 1000;
  const d = Date.parse(v);
  return Number.isFinite(d) ? Math.min(Math.max(d - Date.now(), 0), 3_600_000) : null;
}

/** Sends exact `body` bytes (POST) or nothing (GET); the caller supplies all headers. */
export async function safeRequest(method: "GET" | "POST", rawUrl: string, body: string, headers: Record<string, string>, opts: ClientOptions): Promise<PostResult> {
  const url = validateCallbackUrl(rawUrl, opts.allowInsecure);
  if (!url) return { ok: false, status: null, category: "invalid_url", retryAfterMs: null };
  const target = await resolveSafe(url, opts);
  if (typeof target === "string") return { ok: false, status: null, category: target, retryAfterMs: null };
  const isHttps = url.protocol === "https:";
  const request = isHttps ? httpsRequest : httpRequest;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const { promise, resolve } = Promise.withResolvers<PostResult>();
  let settled = false;
  // Whole-exchange deadline: the socket `timeout` alone only covers idle periods (slow drip).
  const deadline = setTimeout(() => {
    req.destroy();
    done({ ok: false, status: null, category: "timeout", retryAfterMs: null });
  }, opts.timeoutMs);
  const done = (r: PostResult) => {
    if (!settled) {
      settled = true;
      clearTimeout(deadline);
      resolve(r);
    }
  };
  type Lookup = (err: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;
  const req = request(
    {
      protocol: url.protocol,
      hostname: host,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      // Connect to the address validated above, not a second DNS answer (rebinding).
      // Node 22 asks for `{all: true}` (happy eyeballs) and then expects an array.
      lookup: (_h: string, o: { all?: boolean } | undefined, cb: Lookup) =>
        o?.all ? cb(null, [{ address: target.address, family: target.family }]) : cb(null, target.address, target.family),
      servername: isIP(host) ? undefined : host,
      headers: { ...headers, "content-length": String(Buffer.byteLength(body)), "user-agent": "tern-dot-bridge/0.1" },
      timeout: opts.timeoutMs,
      agent: false,
    },
    (res) => {
      const status = res.statusCode ?? 0;
      const ra = retryAfter(res.headers["retry-after"]);
      const category: ErrorCategory = status >= 500 ? "http_5xx" : "http_4xx";
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size <= 65_536) {
          chunks.push(c);
          return;
        }
        // Oversized bodies are never read further; destroy() emits neither end nor error, so settle here.
        res.destroy();
        done(status >= 200 && status < 300 ? { ok: true, status, body: "", retryAfterMs: ra } : { ok: false, status, category, retryAfterMs: ra });
      });
      res.on("end", () => {
        if (status >= 200 && status < 300) done({ ok: true, status, body: Buffer.concat(chunks).toString("utf8"), retryAfterMs: ra });
        // 3xx is a failure: redirects are never followed.
        else done({ ok: false, status, category, retryAfterMs: ra });
      });
      res.on("error", () => done({ ok: false, status, category: "connection_refused", retryAfterMs: null }));
    },
  );
  req.on("timeout", () => {
    req.destroy();
    done({ ok: false, status: null, category: "timeout", retryAfterMs: null });
  });
  req.on("error", (err: NodeJS.ErrnoException) => {
    const tls = /CERT|SSL|TLS|self.signed|unable to verify/i.test(`${err.code} ${err.message}`);
    done({ ok: false, status: null, category: tls ? "tls_error" : "connection_refused", retryAfterMs: null });
  });
  req.end(body);
  return promise;
}

/** Standard Webhooks headers; during rotation both secrets sign (space-separated). */
export function signedHeaders(msgId: string, subscriptionId: string, body: string, secrets: string[], at: Date): Record<string, string> {
  const signature = secrets.map((s) => new Webhook(s).sign(msgId, at, body)).join(" ");
  return {
    "content-type": "application/json",
    "webhook-id": msgId,
    "webhook-timestamp": String(Math.floor(at.getTime() / 1000)),
    "webhook-signature": signature,
    "x-mcp-subscription-id": subscriptionId,
  };
}

/** `whsec_` + base64 decoding to 24–64 bytes. */
export function validSecret(secret: unknown): secret is string {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return false;
  const b64 = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return false;
  const n = Buffer.from(b64, "base64").length;
  return n >= 24 && n <= 64;
}

export const challengeNonce = () => randomBytes(24).toString("base64url");
