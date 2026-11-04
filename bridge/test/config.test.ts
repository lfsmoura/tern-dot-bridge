import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ConfigSchema, loadConfig } from "../src/config.ts";

describe("configuration", () => {
  it("the commented example validates", () => {
    const cfg = loadConfig(join(import.meta.dirname, "..", "..", "examples", "config.example.jsonc"));
    assert.equal(cfg.privacy.transcripts, "off");
    assert.equal(cfg.projects.list.length, 2);
  });

  it("refuses unsafe or contradictory settings", () => {
    const bad: Array<[string, unknown]> = [
      ["insecure callbacks outside simulation", { events: { allow_insecure_callbacks: true } }],
      ["shared listener", { mcp: { port: 47821 } }],
      ["oauth without https", { oauth: { enabled: true, issuer: "http://x.example", resource: "http://x.example/mcp" } }],
      ["transcript export", { privacy: { transcripts: "on" } }],
      ["non-loopback bind", { ingest: { host: "0.0.0.0" } }],
      ["telemetry", { telemetry: true }],
      ["unknown key", { exporter: {} }],
    ];
    for (const [why, raw] of bad) assert.equal(ConfigSchema.safeParse(raw).success, false, why);
  });
});
