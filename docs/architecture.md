# Architecture and state semantics

```mermaid
flowchart TB
  subgraph Tern["Tern windows (one VM per window)"]
    O1[tern-dot-observer<br/>window.luau] -.standby.-> L
    O2[tern-dot-observer<br/>window.luau] -->|leader: snapshot every ~1 s| L
  end
  subgraph Bridge["tern-dot-bridge (Node 22, 127.0.0.1)"]
    L[ingest listener :47821<br/>bearer + X-Tern-Dot-Observer] --> T[(SQLite WAL<br/>one transaction per observation)]
    T --> R[reducer<br/>activity · outcome · freshness]
    R --> T
    T --> OB[outbox<br/>per-subscription rows · digests]
    OB --> W[delivery worker<br/>reconcile → sign → POST]
    P[public listener :47822<br/>OAuth AS + MCP tools/events] --> T
    LO[local listener :47823<br/>static tokens, loopback only] --> T
  end
  W -->|signed HTTPS webhooks| CG[ChatGPT callback → dot]
  CG -->|Secure MCP Tunnel or approved HTTPS| P
```

## Components

- **Observer** (`tern-plugin/`):
  - Polls `cx.agents:list()` with at most one request in flight.
  - Records `agent_finished` signals into a bounded in-memory queue. Observation wire v2 assigns each capture a positive, per-observer-instance monotonic `id`; retries retain that id.
  - Builds an allowlisted payload and drops raw commands, titles and environment variables in Luau, at the earliest boundary.
  - Sends question text for waiting agents, and a bounded turn excerpt when a turn finishes, unless the bridge's report policy denies that cwd.
  - Reads `cx.git:repo` (cached) for a repo basename and branch, and `cx.agents:transcript` (last 40 messages, omp only) when a finish signal is queued. It does not send the git root or a full transcript.
  - Does no crypto or database work, and nothing on the UI thread beyond list/encode plus those two reads.
- **Ingestion** (`bridge/src/ingest/`):
  - Accepts only observation wire v2 and uses a strict, bounded zod schema.
  - Runs one `BEGIN IMMEDIATE` transaction for: request dedupe, lease, signal-id dedupe, reduction, event insert, outbox fanout, observer progress, and observation ledger.
  - `observer_progress` stores the last applied signal id and cumulative gap totals per observer instance. Only accepted leader snapshots reduce signals and advance progress; standby, heartbeat and old-`seq` posts do not.
  - Gap counters are cumulative for an observer instance. The bridge records only `dropped_signals - stored_total` when positive, then stores the new total, so a lost acknowledgement and retry cannot duplicate a `capture_gap` loss.
  - Returns 200 only after `COMMIT` (`synchronous=FULL`).
- **Source adapter** (`bridge/src/adapters/source.ts`): the only place Tern-0.9.5 meanings live (state names, `agent_finished`, exit status). `adapters/mock.ts` speaks the same wire contract.
- **Reducer** (`bridge/src/domain/reducer.ts`): pure and deterministic. Ids are hashes, and time is the bridge receive time. HTTP handlers never infer state.
- **Outbox / delivery** (`bridge/src/events/`):
  - One active `tern.updates` subscription per authenticated client, with selected event types and filters stored in strict arguments. Its id is deterministic over `(principal, client_id)`.
  - Per-event delivery rows and deterministic event ids. Digest rows retain claims on their source event sequences until the delivery becomes final.
  - At-least-once delivery with jittered exponential backoff and bounded attempts. Before every attempt, direct payload privacy and subscription selection are checked again; digests are rebuilt from claims against current filters and project policy.
  - Dead letters and losses are recorded.
- **MCP** (`bridge/src/mcp/`): five read-only tools and `events/*` on the official SDK's stateless `2026-07-28` handler.
- **OAuth** (`bridge/src/oauth/`): a single-owner OAuth 2.1 authorization server. Approval happens out-of-band with `tern-dot-bridge oauth approve CODE` on the Mac.

## Identity

| Level | Identifier | Notes |
| --- | --- | --- |
| Installation | `inst_…` random, in the DB | One per bridge database. |
| Observer instance | `obs_…` random per window VM load | A reload gets a new instance. |
| Observation scope | `scope_…` = FNV of connected hosts' `kind:name` | Windows attached to the same hosts share a scope. |
| Finish signal | positive integer, monotonic within one observer instance | Assigned when the signal enters the observer queue and retained across request retries. The bridge applies only ids above that instance's durable high-water mark. |
| Session lifetime | `ses_` = hash(installation, scope, pane, lifetime#) | A pane disappearing then reappearing, a changed command hash, or an exited agent running again each start a **new lifetime**. Title, model and cwd never establish identity. |
| Work generation | integer per session | Starts when activity goes idle/exited→running, or when a turn result arrives for an already-closed generation. Resuming from `waiting_input` is the same generation. |
| Input request | `req_` = hash(session, generation, ordinal) | A materially changed request (different last-message hash while still waiting) gets a new id. |
| Event | `evt_` = hash(installation, session, sequence) | Stable across retries and restarts. |
| Subscription | `sub_` = hash(principal, OAuth `client_id` or `"local"`) | One active subscription per client. Re-subscribing replaces its URL, secret, selected types, filters and TTL. |

### Multi-window and continuity

- Each window runs its own observer VM.
- The bridge grants a **lease per scope** (5 s, renewed by every leader post).
  - Other observers get `role: standby` and send heartbeats only, and their data is ignored.
  - When the leader's window closes, the lease expires and a standby takes over.
- The new leader's first snapshot is a **baseline**:
  - Sessions with the same scope and pane continue with `continuity: "uncertain"`, because the docs say pane ids aren't comparable across windows.
  - New panes are `discovered`, not `started`.
- A late post from the old leader is answered `standby` and can't overwrite newer state. Within a leader, `seq ≤ last_seq` is ignored, so ordering never depends on wall clocks. Wall-clock jumps are counted (`observer_clock_jumps`) and otherwise ignored.

## State semantics

| Observation | Interpretation (tested in `bridge/test/state.test.ts`) |
| --- | --- |
| Present at the first snapshot of a leader or after a gap | `discovered` (never "started") |
| Appears during continuous observation | `started` (inferred from appearance; Tern gives no creation time) |
| `working` | activity `running`; not proof of progress |
| `waiting_input`, confirmed on two polls ≥ 900 ms apart | `input_required`, request `pending`, evidence `structured_state/explicit` |
| `working → idle`, held ≥ 2.5 s across two polls | `became_idle`, outcome **unknown** |
| `agent_finished: done` | `completed`, outcome `successful`, **scope turn**, evidence `agent_finished_event`. No separate idle event. |
| `agent_finished: failed` | `failed`, scope turn |
| Exited, status 0 or unknown | `exited`, outcome unknown (scope process) |
| Exited, non-zero status | `failed`, scope process (a program failure, not a task failure) |
| Exited, 130/143 | `exited`, outcome `canceled` (inferred) |
| Agent says "done" in text | nothing; text never produces an outcome |
| Pane disappears | `observation_lost` (`disappeared` or `removed` on a `closed` signal); outcome unchanged |
| Scope silent ≥ 10 s (sleep, Tern closed) | sessions `stale`; last-known state kept; one health event (rate-limited) |
| Next snapshot after silence | `observation_restored`, then reconciled transitions flagged `delayed` |
| `running` again after idle | new work generation |

### Debounce and freshness defaults

- **`input_debounce_ms` = 900.** It needs a second poll, so a paused-progress flicker isn't an alert. Fresh input is still captured within about two poll intervals.
- **`idle_debounce_ms` = 2500.** Tool calls make progress flicker between working and idle.
- **`stale_after_ms` = 10000.** Ten missed polls; long enough for a busy UI thread, short enough to notice sleep.
- **`gap_after_ms` = 30000.** Silence this long makes the next snapshot reconciliation rather than live activity.

Focusing a pane never clears a request. Only a structured state change, a turn result, or the session ending does. When the session ends, the request becomes `unknown`.

## Delivery policy

| Domain event | `tern.updates` `data.event_name` | Priority |
| --- | --- | --- |
| `input_required` | `tern.session.input_required` | high (immediate) |
| `failed` | `tern.session.failed` | high |
| `completed` | `tern.session.completed` | normal |
| discovered, started, state_changed, became_idle, input_resolved, exited, observation_lost/restored | `tern.session.activity_digest` (≤ 1 per 10 min per subscription) | low |
| `health_changed` | `tern.bridge.health_changed` (status changes only, ≥ 15 min apart) | low |

Before each attempt, the worker reconciles the delivery:

| Condition | Result |
| --- | --- |
| Subscription inactive, expired or unauthorized | `canceled` |
| Event type or filters no longer selected | `canceled` |
| Export disabled | held |
| Project disabled | direct item `canceled`; digest item removed during rebuild; an empty digest is `suppressed` |
| Preview disabled since enqueue | stored preview removed and privacy changed to `metadata_only` |
| Older than 24 h | `expired` (recorded as a loss) |
| `input_required` whose request is no longer pending | `suppressed` (audit row kept) |
| Session stale | held up to 30 s for reconciliation, then sent labeled `stale` |

How each response is handled:

| Response | Handling |
| --- | --- |
| 2xx | `delivered` |
| 410 | dead, and the subscription is revoked |
| 413 | dead |
| 408/425/429/5xx, timeout, connection error, TLS error | retried with `2 s × 2^n × [0.5,1)`, capped at 15 min, 6 attempts, honoring `Retry-After` |
| Other 4xx | dead |

## Replay contract

- The catalog has one event, `tern.updates`. A client subscribes once with a non-empty unique `arguments.types` array; `data.event_name` discriminates the unchanged session, digest and health payloads.
- Event types don't support protocol replay: `cursor: null`, `truncated: false`. Missed events cannot be recovered through a subscription.
- `tern_list_events` serves retained history (7 days by default):
  - Its HMAC-protected cursor is opaque.
  - `history_gap_before_cursor` reports when retention removed events after the caller's cursor.
- Transitions that happened between polls or while nothing was observing are not in history, and the tool says so.

## Durability and limits

- The outbox is bounded at 10,000 rows or 32 MiB. At 80%, health reports `outbox_near_capacity`.
- On overflow, the oldest low-priority rows go first, then normal ones. High-priority rows may exceed the bound by 20% before being dropped. Every drop is a `losses` row.
- Retention never deletes an event still referenced by a pending delivery, digest item or pending digest claim. Claims are deleted atomically whenever their delivery leaves `pending`.
- Observer progress is pruned after the same one-day window as the observation request ledger.
- The Mac being asleep or off stops everything. Nothing observes then, and no paid hosting is assumed.
