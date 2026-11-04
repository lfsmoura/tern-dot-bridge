// Publishes the versioned JSON Schemas in schemas/ from the runtime zod
// schemas, so documentation and validation cannot drift. `--check` fails
// when the committed files are out of date.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../bridge/src/config.ts";
import { DomainEventSchema } from "../bridge/src/domain/schema.ts";
import { DigestData, HealthData, SessionEventData, SubscriptionArgs, UpdatesData } from "../bridge/src/events/catalog.ts";
import { ObservationBody, ObservationResponse } from "../bridge/src/ingest/schema.ts";

const dir = join(import.meta.dirname, "..", "schemas");
const files: Record<string, z.ZodType> = {
  "observation.v2.json": ObservationBody,
  "observation-response.v1.json": ObservationResponse,
  "domain-event.v1.json": DomainEventSchema,
  "event-subscription-arguments.v1.json": SubscriptionArgs,
  "event-updates-payload.v1.json": UpdatesData,
  "event-session-payload.v1.json": SessionEventData,
  "event-digest-payload.v1.json": DigestData,
  "event-health-payload.v1.json": HealthData,
  "config.v1.json": ConfigSchema,
};

let stale = 0;
for (const [name, schema] of Object.entries(files)) {
  const text = `${JSON.stringify({ $id: `tern-dot-bridge/${name}`, ...z.toJSONSchema(schema, { target: "draft-2020-12", io: "input", unrepresentable: "any" }) }, null, 2)}\n`;
  const path = join(dir, name);
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(path, "utf8");
    } catch {
      current = "";
    }
    if (current !== text) {
      console.error(`stale: schemas/${name} (run npm run schemas)`);
      stale += 1;
    }
  } else {
    writeFileSync(path, text);
    console.log(`wrote schemas/${name}`);
  }
}
process.exitCode = stale ? 1 : 0;
