# Contract research notes (2026-10-23)

These notes back up the compatibility matrix. Re-check them against the live pages before changing wire behavior.

## MCP `2026-07-28` (Streamable HTTP)

Source: modelcontextprotocol.io/specification/2026-07-28 (transport, versioning, server/discover, schema.ts), and probes of `@modelcontextprotocol/server` 2.3.1 / 2.4.0.

Transport:
- One endpoint, POST only (GET/DELETE → 405).
- No protocol sessions; `Mcp-Session-Id` is ignored.
- Requests carry:
  - `Content-Type: application/json`;
  - `MCP-Protocol-Version`;
  - `Mcp-Method`;
  - `Mcp-Name` for `tools/call`, `prompts/get` and `resources/read`.
- A header mismatch gets HTTP 400 with `-32020`.
- An unsupported version gets HTTP 400 with `-32022` and `data {supported, requested}`.

Request metadata:
- Every request has `params._meta` with `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` (required), plus `clientInfo` (optional).
- `ping` and `initialize` are gone from the revision. The SDK still answers legacy `initialize` statelessly by default.

`server/discover` result:
- `resultType`, `supportedVersions`, `capabilities`, `ttlMs`, `cacheScope`;
- optional `instructions`;
- `_meta.serverInfo`.

Tools:
- `tools/list` results carry `ttlMs`/`cacheScope`. Tool annotations default to `readOnlyHint:false`, `destructiveHint:true`, `idempotentHint:false`, `openWorldHint:true`, so the bridge sets all four explicitly.

SDK behavior and gaps:
- The SDK adds `resultType:"complete"` and `_meta.serverInfo` to every result, custom ones included.
- It routes custom methods (`events/*`) through `setRequestHandler`.
- It never authenticates or checks Host/Origin; the bridge does both.
- Its client-side zod `ServerCapabilitiesSchema` strips `events`, so tests use raw HTTP.

Authorization (MCP spec):
- RFC 9728 protected-resource metadata with `authorization_servers`.
- `WWW-Authenticate: Bearer resource_metadata=…`.
- RFC 8707 `resource` in the authorize and token requests.
- The audience is validated.

## OpenAI MCP Events

Source: developers.openai.com/plugins/build/mcp-events, plus the draft design sketch it references.

What the integration supports:
- Webhook delivery only. Polling, streaming, and the draft's `gap`/`terminated` notifications are not supported.
- `events/subscribe` params: `name`, `arguments`, `delivery {mode, url, secret}`, `cursor`, optional `ttlMs`.
  - Tern Dot publishes one catalog event, `tern.updates`; `arguments.types` is a required non-empty unique selection, and `data.event_name` discriminates the payload.
  - The subscription id is deterministic over (principal, authenticated client id) only, so one client has one replaceable subscription while another client's subscription remains independent.
  - Result: `{id, refreshBefore, cursor, truncated}`.

Callback verification:
- Before activating, POST `{type:"verification", challenge}`, signed, with `webhook-id` `msg_verification_*` and `X-MCP-Subscription-Id`.
- Require a 2xx echo of `{challenge}`, compared in constant time.
- Cache the result per (principal, URL).
- On failure: `-32015` with `data.reason`.
- Callbacks must be HTTPS. Validate addresses at connect time, block non-public addresses, and don't follow redirects.

Event body and signing:
- Body `{eventId, name, timestamp, data, cursor}`.
- Headers: `webhook-id` = `eventId`, `webhook-timestamp` (unix seconds), `webhook-signature` (Standard Webhooks), `X-MCP-Subscription-Id`.
- One event per request, ≤ 256 KiB. Keep the `eventId` across retries, with a fresh signature each attempt. Never retry 410 or 413.

Refresh, rotation and expiry:
- A refresh re-calls subscribe before `refreshBefore` and replaces that client's URL, selected types, filters and TTL.
- `ttlMs: null` requests no expiry; otherwise grant no more than requested, except for a minimum floor.
- A new secret replaces the old one, with dual signing for a short window.
- Unsubscribe takes `(name: "tern.updates", arguments, delivery.url)`, ends only the calling client's subscription, is idempotent, and returns `{}`.

Error codes:
- The draft now numbers its codes `-32023..-32027` (CallbackEndpointError `-32027`).
- OpenAI documents `-32015`, the draft's earlier numbering. The bridge follows OpenAI (see compatibility for the inference on the sibling codes).

## OpenAI plugin connection and auth

Sources:
- developers.openai.com/plugins/quickstart, /plugins/deploy/connect-chatgpt, /plugins/build/auth, /plugins/build/plugins;
- developers.openai.com/api/docs/guides/secure-mcp-tunnels;
- learn.chatgpt.com/docs/dots.

Personal route:
- Plugins → + → Add custom MCP server (URL or Tunnel, auth) → Create as a plugin → install from Personal → use it in a Work chat or with a dot.

Auth:
- Options are noauth, OAuth 2.1, or mixed. ChatGPT "cannot present custom API keys".
- OAuth needs:
  - protected-resource metadata;
  - AS metadata with `code_challenge_methods_supported: ["S256"]`;
  - the `resource` parameter echoed;
  - CIMD (`https://chatgpt.com/oauth/client.json`), DCR, or a predefined client;
  - RFC 9207 `iss` for the stable redirect `https://chatgpt.com/connector_platform_oauth_redirect`, otherwise `https://chatgpt.com/connector/oauth/{callback_id}`.

Secure MCP Tunnel:
- Customer-run `tunnel-client` long-polls OpenAI and forwards to a local stdio/HTTP MCP server.
- It needs a `tunnel_id`, an API key with Tunnels Read + Use, and an org/workspace association.
- Limits: 600 requests/min, 10 MiB, 120 s, 1,000 queued requests.
- "The authorization server itself is not automatically tunneled."
- Current tunnel-client docs say `2026-07-28` self-contained requests pass through.

Dots:
- They use supported plugins installed and enabled for the account, subject to workspace permissions.
- Eligibility is limited by plan and region.
