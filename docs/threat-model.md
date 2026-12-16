# Privacy and threat model

## What leaves the Mac

**Local-first is not offline.** For a dot to know anything, selected metadata must reach ChatGPT, through tool results and signed webhook events.

What leaves by default (`projects.reports: "all"`, every project that does not set `preview: false`):
- opaque ids (`inst_`, `ses_`, `prj_`, `req_`, `evt_`);
- a directory basename, git repo basename and branch (not the absolute path);
- the agent program label and the model name;
- activity, outcome, freshness, evidence kinds, observation times;
- a bridge-generated summary sentence;
- the waiting agent's question, and a finished turn's prompt, final message, file names and short commands (each capped at 500 characters after redaction).

What never leaves:
- absolute paths, the cwd itself and usernames (home directories in excerpts collapse to a basename);
- pane ids, titles and environment variables;
- repository remotes, file contents and full tool output;
- full transcripts (`privacy.transcripts` only validates `"off"`).

`"reports": "off"` is metadata only: unlisted sessions stay "Unlisted project" and no question or turn text is stored. `"reports": "opt_in"` is the previous per-root `preview: true` switch. The observer drops text for denied roots before it posts; the bridge drops it again if policy changed.

Run `npm run bridge -- preview-export` to see exactly what tools would return right now.

## Assets and boundaries

| Asset | Where | Protection |
| --- | --- | --- |
| Ingest secret | `secrets/ingest.token` (0600, 0700 dir) | Bearer on the loopback ingest listener only. Never logged or printed. |
| Local MCP tokens | `secrets/local-tokens.json` (SHA-256 only) | Loopback-only listener. Refuses forwarded requests. Printed once. |
| OAuth codes and tokens | SQLite (SHA-256 only) | Audience-bound to `oauth.resource`. 1 h access tokens, rotating refresh tokens with reuse detection, `oauth revoke-all`. |
| Webhook signing secrets | SQLite `subscriptions.secret` (DB file 0600) | Supplied by ChatGPT per subscription. Used only for HMAC. Never in logs, tool output or health. |
| Tunnel credentials | Owned by `tunnel-client` | Never read or stored by the bridge. |
| Session history | SQLite, 7-day retention | Redacted previews only. `purge --yes` deletes everything. |

## Threats and controls

| Threat | Controls | Tests |
| --- | --- | --- |
| **Malicious agent output** (prompt injection in previews, labels or titles) | Titles are never collected. Previews are opt-in, redacted, control-stripped and bounded. Summaries are generated from enums, never from text. MCP `instructions` and the skill mark these fields as untrusted data. No tool can act on anything. | `privacy.test.ts` "injected instruction … stays quoted data"; corpus classifier never outputs `explicit` |
| **Other local processes or users** | Every listener binds 127.0.0.1. The ingest needs a bearer token plus `X-Tern-Dot-Observer: 1`, and refuses any `Origin`, non-loopback `Host`, wrong content type and oversize bodies. Secrets are 0600. Local MCP refuses `X-Forwarded-For`/`Forwarded`. | `events.test.ts` authorization suite |
| **Browser / DNS rebinding against loopback** | `Host` allowlist on every listener (421/403). `Origin` refused on MCP and ingest. No CORS headers. | Host-rebinding tests (ingest and public MCP) |
| **Accidental public exposure** | Three separate listeners; only the public one is meant to be tunneled or proxied. It serves nothing without OAuth (401 + challenge), and has no admin or ingest routes. Approvals happen only through the local CLI. | `oauth-mcp.test.ts` |
| **Stolen tokens** | OAuth access tokens are short-lived and resource-bound. Refresh reuse revokes the family. `oauth revoke-all` also revokes subscriptions and cancels queued deliveries. Local tokens are useless off-box. | `oauth.test.ts`, `events.test.ts` "revoked access…" |
| **Unauthorized subscribers / cross-user lookups** | Every tool, `events/list`, subscribe and unsubscribe checks that principal == configured owner. OAuth requests carry the verified token's `client_id`; local requests use `"local"`. One deterministic subscription per `(principal, client_id)` prevents one client from replacing or ending another's subscription. Arguments are strict, so `user_id` is rejected. Filters apply server-side after authorization. | intruder-principal and multi-client tests |
| **Forged or replayed deliveries** | Standard Webhooks HMAC over id.timestamp.body with a fresh timestamp per attempt; dual signatures only during rotation. A stable `eventId` lets receivers deduplicate even when current policy rebuilds a digest body. The mock receiver enforces ±5 min. | receiver verification, rotation, restart-resend dedupe |
| **Callback SSRF** | https only; no userinfo or fragment. Every resolved address must be globally routable (IANA special-purpose blocks, IPv4-mapped IPv6 unwrapped). The socket connects to the validated address while TLS verifies the hostname. No redirects. 64 KiB response cap, 10 s timeout. Error categories only, never response bodies. CIMD fetches are additionally limited to `chatgpt.com`. | `privacy.test.ts` destination suite |
| **Flooding a victim URL** | A verification challenge is required before activation, cached per (principal, URL) for 24 h. Active subscriptions are capped at 50, with the capacity check serialized in the activation transaction. | lifecycle and concurrent-capacity tests |
| **Leakage through logs or diagnostics** | `MetaLog` accepts only identifier-like values, rotates at 5 MiB, keeps 3 files, mode 0600. Health exposes categories, counts and ages only. | log scan test |
| **Stale queue after revocation, selection or scope change** | Each item is reconciled at send time against subscription status, selected types and filters, expiry, principal, export switch and current project policy. Preview revocation strips stored text. Claimed digests are rebuilt, dropping disabled projects from both items and counts; an empty digest is suppressed. | revocation, replacement, preview-disable and digest-scope regression tests |

## Limits we do not claim to solve

- Redaction is pattern-based defense in depth. Arbitrary text may still contain sensitive content. Reports are on by default because this bridge is a single-user install; set `projects.reports` to `"off"` when they should not be.
- A compromised user account on the Mac can read the DB and secrets. The bridge runs with your privileges.
- What ChatGPT does with delivered data follows OpenAI's policies and your workspace controls.
- No telemetry is sent (`telemetry` must be `false`).

## Data purge / uninstall

1. Stop the bridge.
2. In ChatGPT, stop monitoring and remove the plugin.
3. Run `npm run bridge -- oauth revoke-all`.
4. Run `npm run bridge -- purge --yes`.
5. Run `tern plugin unlink tern-dot-observer`.
6. Remove the LaunchAgent plist if you installed one.

## Future bidirectional control (deferred)

Replying to agents or approving actions would need:
- a separate threat model;
- per-action authorization bound to an authenticated session;
- replay protection;
- an explicit, user-approved scope.

None of that exists in this MVP, and the tests assert that no control API is called.
