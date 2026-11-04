// Runs the Worker handler in Node with BRIDGE bound to plain fetch against the
// local bridge, to check path filtering and pass-through before deploying.
import worker from "./src/index.js";

const env = { BRIDGE: { fetch: (u, i) => fetch(u, i) } };
const base = "https://tern-dot.example.workers.dev";
const call = (path, init = {}) => worker.fetch(new Request(base + path, init), env);

const results = {
  mcp_unauth: (await call("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status,
  ingest_blocked: (await call("/v1/observations", { method: "POST", body: "{}" })).status,
  traversal_blocked: (await call("/mcp/../v1/observations")).status,
  random_blocked: (await call("/admin")).status,
};
console.log(JSON.stringify(results));
const ok = results.mcp_unauth === 401 && results.ingest_blocked === 404 && results.random_blocked === 404;
process.exitCode = ok ? 0 : 1;
