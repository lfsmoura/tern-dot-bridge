# Verification report (sanitized)

Date: 2026-10-23. Machine: macOS arm64, Node 22.22.2, Tern 0.9.5 installed but **not modified**.

## Automated checks

`npm run check` → exit 0:

| Step | Result |
| --- | --- |
| `tsc -p tsconfig.json` (strict, erasable-only TS) | 0 errors |
| `scripts/write-schemas.ts --check` (published schemas match runtime validators) | up to date |
| `node --test bridge/test/**/*.test.ts` | **143 passed, 0 failed** |
| `scripts/luau-check.ts` | `luau-analyze` strict on 5 files: ok; **27 Luau tests passed** |

### Coverage of the test plan

| Area | Suites |
| --- | --- |
| First load, genuine starts, working→waiting→working→idle, repeated turns, null metadata, unknown future states | `state.test.ts` |
| Idle ≠ completion; exit without evidence = unknown; a disappearing pane is never success; turn result vs process exit vs textual claim | `state.test.ts`, `review-regressions.test.ts` |
| Real, quoted, rhetorical, answered, permission and changed requests (corpus records known false positives and negatives) | `privacy.test.ts` corpus, `state.test.ts` |
| Look-alike sessions, multiple windows/leases, failover, plugin reload (new instance), pane reuse, program change | `state.test.ts` |
| Silence/sleep → stale, restore, clock jump, out-of-order and duplicate sequences, resolved-while-offline | `state.test.ts` |
| Restart before/after durable acceptance and before/after acknowledgment; duplicate ingress and delivery; per-subscriber dedupe | `events.test.ts` durability |
| Retryable/permanent failures, 410/413, capacity drops with recorded losses, retention gaps, pending never purged | `events.test.ts`, `tools.test.ts` |
| Lifecycle, renewal, TTL floor/cap, expiry, secret rotation dual-signing, revocation, unsubscribe, filter isolation, no-replay contract | `events.test.ts` |
| Missing or invalid credentials, intruder principal, `user_id` injection, browser origin, Host rebinding, oversize/malformed/unexpected fields | `events.test.ts`, `oauth-mcp.test.ts` |
| Invalid signatures (receiver verifies the HMAC independently), unsafe destinations, multi-answer DNS, redirects, oversized and slow responses | `privacy.test.ts` |
| Metadata-only exports no text, paths or pane ids in events **and** tools; opt-in revocation is enforced in tools | `privacy.test.ts` |
| Secret redaction fixtures, metadata-log scan, no control APIs in the plugin, no process spawning in the bridge | `privacy.test.ts` |
| OAuth 2.1: metadata, DCR, CIMD, PKCE, `iss`, refresh rotation and reuse, revocation → MCP 401 | `oauth.test.ts`, `oauth-mcp.test.ts` |
| Observer: single in-flight request, backoff, standby heartbeats, signal queue/gap, preview policy, loopback-only URL, no raw commands | `tern-plugin/tests/observer_test.luau` |

Security review: an independent review pass found 10 issues. All were fixed, and each has a regression test (`review-regressions.test.ts` and the updated destination/OAuth tests).
- P0: the pinned-address `lookup` broke hostname callbacks on Node 22.
- P1: oversize responses hung delivery.
- P1: subscribe raced revocation.
- P2: a late exit status did not report the failure.
- P2: an exited request was still alerted.
- P3: SNI for IPv6 literals.
- P3: DCR/pending exhaustion.
- P3: summaries used the session's current outcome instead of the event's.
- P3: projects removed from the config were still exported.
- P3: a re-entered request was duplicated.

### Measurements

| What | Result | Note |
| --- | --- | --- |
| Bridge ingest of a 200-agent snapshot | ≈ 3.8–4.1 ms | In-memory SQLite, from `tools.test.ts`. A file DB with `synchronous=FULL` adds fsync cost. |
| Observer snapshot build time in Tern | **1.6 ms last, 4.1 ms max** (live, 5 agents) | From `health.observers[].observer_snapshot_ms`. Budget is 50 ms per call. |
| Fresh input capture | Two polls (input debounce 900 ms at a 1 s poll) | `events.test.ts` confirms capture on the 2nd snapshot |
| Callback latency, dot latency | **not run** | Needs a live account. No end-to-end latency guarantee is claimed. |

## Mock end-to-end (`npm run bridge -- simulate`)

This run used a mock observer and a mock receiver. There was no Tern and no ChatGPT. Ids are opaque and specific to the run.

| Stage | Result | Evidence |
| --- | --- | --- |
| 1. Observed session and canonical id | passed | `ses_f2b4…`; first event `tern.session.discovered` |
| 2. Stored transition and event id | passed | `evt_a1e1…` (`input_required`) |
| 3. Event catalog and authorized subscription | passed | `capabilities.events` present; 5 events; `sub_caec…`; `cursor: null` |
| 4. Callback verification and delivery receipt | passed | One delivery; `webhook-id` = `eventId`; 0 rejected signatures |
| 5. Dot received and summarized | **not run** | Needs a live ChatGPT dot. A mock 2xx is not display evidence. |
| 6. Read-only tool consistent | passed | `waiting_input`, request `pending`, freshness `current` |
| 7. Non-matching filter, no notification | passed | Other project's session: 0 deliveries |
| 8. Unsubscribe stops delivery | passed | 0 deliveries after unsubscribe |
| 9. Restart without duplicates or false completion | passed | Events before = after = 9; 0 `completed`; 0 new deliveries |

## Manual smoke (temporary data dir, alternate ports)

- `init` created the dir (0700) and `ingest.token` (0600).
- `token create-local` printed the token once and stored only its hash.
- `start` listened on all three listeners. A curl observation was accepted (`role: leader`), and a local-token `tern_list_sessions` returned the session: `Example app · omp session …`, `running`, `current`.
- The public listener without OAuth answered 401.
- SIGTERM stopped the bridge cleanly. The metadata log held only `bridge_started`/`bridge_stopped`. The DB and secrets were 0600.
- `health`, `config check`, `launchagent print` (prints only) and `purge` (dry run without `--yes`) worked.

## Live checks: not run (needs approval)

| Check | Status | Blocker / next step |
| --- | --- | --- |
| Link `tern-dot-observer` into live Tern | **passed** (approved 2026-10-23) | Plugin `ready`; one leader, 1 snapshot/s; 5 omp sessions `discovered`; a real turn produced `tern.session.completed` (scope turn); bridge restart → no duplicate events |
| Multi-window scope / lease failover in live Tern | not run | Only one window was open. Open a second window and check `health` (one leader) and the observations ledger (standby). |
| Capability probe palette command | not run | Run **Tern Dot: capability probe** in Tern; I didn't drive the palette from a script. |
| Connection path | not run | Chosen: Cloudflare Tunnel on the personal Cloudflare account. Needs a domain on that account and the user's dashboard login (see `docs/setup.md` §6B). |
| ChatGPT custom MCP server + OAuth approval + personal plugin | not run | Account access and approval. Check first: ChatGPT sends `Mcp-Method`/`Mcp-Name` (otherwise `-32020`). |
| Dot subscription, delivery and display; stages 1–9 against a real session | not run | All of the above |

The integration is **not** connected. Do not treat it as working end-to-end until the live checklist in `docs/setup.md §8` passes.

## Tool checksums

Luau 0.743 `luau-macos.zip` (test-only, `.tools/luau`, gitignored), sha256:
- `luau` 08c4781cacc4f16c1025fd954028465a7ff3a458279e4b5fef6eceb19acb8e76
- `luau-analyze` 9cf7ffc17b4a74cae73c1396ae3ee4bba62606024fe95155390604601d5521a6
