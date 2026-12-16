import { z } from "zod";

// Runtime schema for stored domain events (schemas/domain-event.v1.json).
// The reducer's output is validated against it before it is persisted.

const Confidence = z.enum(["explicit", "inferred", "unknown"]);
const TurnReport = z
  .object({
    prompt: z.string().max(520).nullable(),
    assistant: z.string().max(520).nullable(),
    files: z.array(z.string().max(180)).max(8),
    commands: z.array(z.string().max(120)).max(8),
    source: z.enum(["transcript", "last_message", "none"]),
    result: z.enum(["done", "failed"]),
    generation: z.number().int().nonnegative(),
    observed_at: z.string().datetime(),
  })
  .strict();
const Evidence = z.object({ kind: z.string().max(40), confidence: Confidence, detail: z.string().max(64).optional() }).strict();
const Activity = z.enum(["running", "waiting_input", "idle", "exited", "unknown"]);

export const DomainEventSchema = z
  .object({
    schema_version: z.literal(1),
    event_id: z.string().regex(/^evt_[0-9a-f]{20}$/),
    event_name: z.string().regex(/^tern\.(session|bridge)\.[a-z_]+$/),
    installation_id: z.string().regex(/^inst_[0-9a-f]{20}$/),
    session_id: z.string().regex(/^ses_[0-9a-f]{20}$/).nullable(),
    work_generation: z.number().int().nonnegative().nullable(),
    sequence: z.number().int().positive(),
    occurred_at: z.null(),
    observed_at: z.string().datetime(),
    after_gap: z.boolean(),
    project_id: z.string().regex(/^prj_[0-9a-f]{20}$/).nullable(),
    activity: Activity.nullable(),
    previous_activity: Activity.nullable(),
    outcome: z
      .object({
        status: z.enum(["successful", "failed", "canceled", "unknown"]),
        scope: z.enum(["turn", "process"]).nullable(),
        evidence: Evidence,
        generation: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    freshness: z.enum(["current", "stale", "observation_lost"]),
    evidence: Evidence,
    input_request_id: z.string().regex(/^req_[0-9a-f]{20}$/).nullable(),
    detail: z.record(z.string().max(32), z.union([z.string().max(64), z.number(), z.boolean(), z.null()])),
    turn: TurnReport.nullable(),
  })
  .strict();
