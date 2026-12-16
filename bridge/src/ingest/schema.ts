import { z } from "zod";

// Observer → bridge wire contract, version 2 (schemas/observation.v2.json).
// Every string and array is bounded; anything unrecognized is rejected.

const Pane = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Hash = z.string().regex(/^[0-9a-f]{8,64}$/);

export const ObservedAgent = z
  .object({
    pane: Pane,
    /** Tern's raw state string; unknown future values are kept (bounded) and normalized to `unknown`. */
    state: z.string().min(1).max(32),
    /** Allowlisted program label computed in the observer; raw commands never leave Tern. */
    program: z.enum(["omp", "claude", "codex", "gemini", "aider", "opencode", "other", "unknown"]),
    command_hash: Hash.nullable(),
    model: z.string().max(64).nullable(),
    /** Local only: mapped to an opaque project id by the bridge, never exported. */
    cwd: z.string().max(1024).nullable(),
    delivery_error: z.boolean(),
    last_message_hash: Hash.nullable(),
    /** Present only for waiting agents under a preview-enabled root. Untrusted text. */
    last_message: z.string().max(4096).nullable(),
    exit_status: z.number().int().min(-1).max(65535).nullable(),
    /** Basename of the git root. Null when unknown. */
    repo_name: z.string().max(80).nullable(),
    /** Git branch name. Null when unknown. */
    git_branch: z.string().max(80).nullable(),
  })
  .strict();

const TurnWire = z
  .object({
    prompt: z.string().max(4096).nullable(),
    assistant: z.string().max(4096).nullable(),
    files: z.array(z.string().max(256)).max(12),
    commands: z.array(z.string().max(256)).max(12),
    source: z.enum(["transcript", "last_message", "none"]),
  })
  .strict();

export const ObservedSignal = z
  .object({
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    pane: Pane,
    result: z.enum(["done", "failed", "exited", "closed"]),
    mono_ms: z.number().nonnegative().nullable(),
    /** Bounded excerpt captured when the turn finished. Omitted by older observers. */
    turn: TurnWire.nullable().optional(),
  })
  .strict();

export const ObservationBody = z
  .object({
    schema_version: z.literal(2),
    adapter: z.literal("tern-window-agents@1"),
    observer: z
      .object({
        instance: z.string().regex(/^obs_[0-9a-f]{16,32}$/),
        plugin_version: z.string().max(32),
        os: z.string().max(16),
      })
      .strict(),
    scope: z.object({ key: z.string().regex(/^scope_[0-9a-f]{8,64}$/) }).strict(),
    seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    kind: z.enum(["snapshot", "heartbeat"]),
    wall_ms: z.number().nonnegative(),
    mono_ms: z.number().nonnegative(),
    capabilities: z
      .object({
        agents_list: z.boolean(),
        agent_finished: z.boolean(),
        transcript: z.boolean(),
        exit_status: z.boolean(),
        /** True once the observer has seen cx.git:repo. Omitted by older observers. */
        git_repo: z.boolean().optional(),
      })
      .strict(),
    agents: z.array(ObservedAgent).max(256),
    signals: z.array(ObservedSignal).max(256),
    gap: z
      .object({
        dropped_signals: z.number().int().nonnegative(),
        failed_posts: z.number().int().nonnegative(),
        since_mono_ms: z.number().nonnegative().nullable(),
      })
      .strict()
      .nullable(),
    timing: z.object({ poll_ms: z.number().nonnegative(), max_poll_ms: z.number().nonnegative() }).strict().nullable(),
  })
  .strict();

export type ObservationBody = z.infer<typeof ObservationBody>;

export const ObservationResponse = z
  .object({
    accepted: z.boolean(),
    duplicate: z.boolean(),
    role: z.enum(["leader", "standby"]),
    lease_ms: z.number().int(),
    poll_ms: z.number().int(),
    heartbeat_ms: z.number().int(),
    policy: z
      .object({
        preview_roots: z.array(z.string()),
        exclude_programs: z.array(z.string()),
        reports: z.enum(["all", "opt_in", "off"]),
        deny_roots: z.array(z.string()).max(200),
      })
      .strict(),
  })
  .strict();

export type ObservationResponse = z.infer<typeof ObservationResponse>;
