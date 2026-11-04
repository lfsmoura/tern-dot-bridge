// tern-dot edge forwarder: a free workers.dev hostname in front of the bridge's
// PUBLIC listener only (127.0.0.1:47822, reached through a Workers VPC binding
// on the tern-dot Cloudflare Tunnel). It adds no auth of its own and caches
// nothing; the bridge's OAuth protects /mcp. Only MCP and OAuth paths pass;
// everything else is 404 here, so ingestion and local MCP are never reachable.

const ALLOWED = [/^\/mcp$/, /^\/\.well-known\/oauth-(protected-resource|authorization-server)(\/.*)?$/, /^\/oauth\/(authorize|authorize\/status|token|register|revoke)$/];
const HOP = ["connection", "keep-alive", "transfer-encoding", "upgrade", "host", "cf-connecting-ip", "cf-ipcountry", "cf-ray", "cf-visitor", "x-forwarded-for", "x-forwarded-proto", "x-real-ip"];
const MAX_BODY = 1_048_576;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!ALLOWED.some((re) => re.test(url.pathname))) return new Response("not found", { status: 404 });
    const length = Number(request.headers.get("content-length") ?? "0");
    if (length > MAX_BODY) return new Response("too large", { status: 413 });
    const headers = new Headers(request.headers);
    for (const h of HOP) headers.delete(h);
    const target = `http://127.0.0.1:47822${url.pathname}${url.search}`;
    const init = { method: request.method, headers, redirect: "manual" };
    if (request.method !== "GET" && request.method !== "HEAD") init.body = await request.arrayBuffer();
    let upstream;
    try {
      upstream = await env.BRIDGE.fetch(target, init);
    } catch {
      return new Response(JSON.stringify({ error: "bridge_unreachable" }), { status: 502, headers: { "content-type": "application/json" } });
    }
    const out = new Headers(upstream.headers);
    out.set("cache-control", "no-store");
    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};
