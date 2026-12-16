# Setup, operation and troubleshooting

Steps marked **⚠ approval** change your live environment. They're commands for you to review and run; nothing in this repo runs them for you.

## 1. Prerequisites

- macOS and Node.js 22.22+ (the bridge uses `node:sqlite` and TypeScript type stripping).
- Tern 0.9.5 or later. Check with `tern --version`, and re-run `tern plugin types tern-plugin` after upgrades.
- For tests only: the Luau 0.743 CLI in `.tools/luau/`. `npm run test:luau` prints the download URL when it's missing.
- For ChatGPT, all of the following, each subject to your account and workspace controls:
  - an account where plugins are available;
  - an account where dots are available (OpenAI lists Pro tiers, Business Premium, and admin-enabled Enterprise);
  - a connection path: Secure MCP Tunnel or an approved HTTPS hostname (see §6).

## 2. Build and test (no live changes)

```sh
npm ci
npm run check      # typecheck + 143 node tests + Luau analyze/tests
npm run bridge -- simulate   # full pipeline against a mock observer and mock receiver
```

## 3. Configure and initialize

```sh
mkdir -p ~/Library/Application\ Support/tern-dot-bridge
cp examples/config.example.jsonc ~/Library/Application\ Support/tern-dot-bridge/config.jsonc
$EDITOR ~/Library/Application\ Support/tern-dot-bridge/config.jsonc   # projects, labels, previews
npm run bridge -- config check
npm run bridge -- init        # creates the data dir (0700) and the observer's ingest secret (0600)
```

## 4. Run the bridge

```sh
npm run bridge -- start       # foreground; Ctrl-C (SIGINT) or SIGTERM stops cleanly
npm run bridge -- health      # from another terminal; reads the DB, no network
```

**From Tern (status indicator, in use):** `tern plugin link "$PWD/tern-status"` adds `tern-dot-status`.
- A status-line segment shows:
  - `Dot` when the bridge is up, the tunnel is connected and health is ok (`Dot · N` with N active subscriptions);
  - `Dot · stale` or `Dot · degraded` when health isn't ok;
  - `Dot · bridge` or `Dot · tunnel` (red) when one is down;
  - `Dot off` when both are stopped.
- Clicking the segment starts the services or shows status. The palette also has **Tern Dot: start / stop bridge + tunnel / service status**.
- **Autostart:** when Tern opens, the plugin starts whatever is down. To disable it, write `{"autostart": false}` to `~/Library/Application Support/Tern/plugin-data/tern-dot-status/config.json`.
- **Under the hood:** it runs `services/supervisor.ts up|down|status`. That starts the bridge and `cloudflared --token-file …` as detached processes, so they survive a plugin reload or a closed window.
  - A lock file stops several windows from starting duplicates.
  - `down` only stops processes the supervisor started.
  - Logs go to `logs/bridge.out.log` and `logs/cloudflared.log` in the data dir.
- Services don't survive logout or reboot until Tern opens again. If Tern isn't open, nothing observes anyway.

Optional login start **⚠ approval**:
1. Run `npm run bridge -- launchagent print > /tmp/tern-dot.plist` and review the file.
2. Copy it to `~/Library/LaunchAgents/local.tern-dot-bridge.plist`.
3. Run `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.tern-dot-bridge.plist`.

To stop it, run `launchctl bootout gui/$(id -u)/local.tern-dot-bridge`.

## 5. Install the Tern observer **⚠ approval**

```sh
tern plugin link "$PWD/tern-plugin"     # uses the plugin in place; `tern plugin unlink tern-dot-observer` removes it
tern plugin list                        # expect: tern-dot-observer … ready
```

After an upgrade, reload the plugin (or restart Tern) and restart the bridge. `tern plugin list` should show `tern-dot-observer` 0.2.0. Session reports are on by default; see the README section "Session reports (local rollout)".

Then, in Tern's palette:
- **Tern Dot: status** should show `leader` (one window) or `standby` (other windows).
- **Tern Dot: capability probe** writes `probe.json` (counts only) into the plugin's data dir. Use it to fill the untested rows of `docs/compatibility.md`.

This doesn't touch or replace `haptic-alert` or `session-observer`.

## 6. Choose a connection path **⚠ approval**

ChatGPT authenticates MCP servers with **OAuth 2.1 only**; it can't send static API keys. The bridge includes a single-user OAuth server: you approve each authorization on your Mac with `oauth approve CODE`.

Paths:

**A. Secure MCP Tunnel (private; preferred for tools and events).**
- What it needs:
  - an OpenAI Platform organization;
  - a `tunnel_id`;
  - a runtime API key with *Tunnels Read + Use*;
  - `tunnel-client` from `openai/tunnel-client`, pointed at `http://127.0.0.1:47822/mcp`.
- The tunnel carries ChatGPT→MCP requests only. Webhooks still leave your Mac directly over HTTPS.
- **Open question:** OpenAI's guide says "the authorization server itself is not automatically tunneled". If ChatGPT can't reach `/oauth/token` through the tunnel, OAuth fails; that would require path B for the OAuth endpoints. Verify this before relying on A alone.

**B. Approved HTTPS hostname.** Use a reverse proxy or tunnel product you choose, forwarding `https://<host>/` to `http://127.0.0.1:47822/`.
- Check its current terms and cost yourself; nothing here assumes it is free.
- Forward only that port. Never forward 47821 (ingest) or 47823 (local MCP).

**B1. Cloudflare Tunnel on a personal Cloudflare account (chosen).** Steps from developers.cloudflare.com/tunnel/get-started, checked 2026-10-23:
- **Prerequisites:**
  - A **domain on that Cloudflare account**. Cloudflare says it is "required to publish applications". Any registration or plan cost is yours to check.
  - `cloudflared` (installed: 2026.10.3).
- **Use the personal account only.**
  - Sign in to dash.cloudflare.com and pick the personal account in the account switcher; one login can see several accounts.
  - Avoid overwriting existing `~/.cloudflared/` credentials. The token-file-based tunnel below does not require `cloudflared tunnel login`.
- **Steps:**
  1. Networking → Tunnels → **Create Tunnel**, name it `tern-dot`.
  2. Add a **Published application** route: hostname `tern-dot.<your-domain>`, service `http://127.0.0.1:47822`.
  3. Copy the tunnel token into `~/Library/Application Support/tern-dot-bridge/secrets/cloudflared.token` with mode 0600. Keep it out of the shell history.
  4. Run `cloudflared tunnel --no-autoupdate run --token-file "<that file>"` in a terminal. Don't run `sudo cloudflared service install`: it registers a system service. Do that only if you later approve login start.
- **Do not** put Cloudflare Access (Zero Trust login) on this hostname: ChatGPT can't pass it, and OAuth already protects `/mcp`.
- Make sure WAF, Bot Fight Mode or challenge pages don't challenge ChatGPT's server-to-server requests. If `server/discover` never reaches the bridge, check Security → Events for that hostname.
- cloudflared keeps the public `Host` header, so add `tern-dot.<your-domain>` to `mcp.allowed_hosts`.
- Outbound webhooks to ChatGPT leave the Mac directly; they don't use the tunnel.
- **Quick Tunnels** (`trycloudflare.com`, no account) are not suitable here:
  - The hostname changes on every run, which breaks the OAuth issuer and the ChatGPT connector URL.
  - Cloudflare documents them as testing-only, with no uptime guarantee.

**B2. Cloudflare Worker + Workers VPC (no custom domain).**
- Copy `cloudflare-worker/wrangler.example.jsonc` to `cloudflare-worker/wrangler.jsonc`, then replace the account ID and VPC service ID with your own values. The live file is ignored by Git.
- Configure the VPC service to reach only the public listener through your tunnel: `http://127.0.0.1:47822`.
- Deploy from `cloudflare-worker/` using `npx wrangler deploy`. Use the resulting HTTPS Worker origin for the OAuth issuer and its `/mcp` URL for the resource.
- The VPC target uses the loopback host; keep `127.0.0.1` in `mcp.allowed_hosts`. Never route the ingest or local MCP listener through the Worker.
- Keep tunnel/API tokens, runtime databases, logs and project configuration outside the checkout, under the bridge data directory. Do not publish `.wrangler/` state.

For either path, set in the config, then restart the bridge:
- `oauth.enabled: true`;
- `oauth.issuer: "https://<host>"`;
- `oauth.resource: "https://<host>/mcp"`;
- add `<host>` to `mcp.allowed_hosts`.

## 7. Connect ChatGPT as a personal plugin **⚠ approval**

1. ChatGPT → **Plugins** → **+** → **Add custom MCP server**.
   - Name: `Tern Dot`.
   - URL: `https://<host>/mcp`, or choose **Tunnel** and the tunnel.
   - Authentication: OAuth (DCR or CIMD; both are supported).
2. When the browser shows a code, run `npm run bridge -- oauth pending`.
   - Check that the client is ChatGPT and the redirect is `chatgpt.com`.
   - Then run `npm run bridge -- oauth approve <CODE>`.
3. Accept the risk warning → **Create as a plugin** → install it from **Personal**.
4. On the plugin page, confirm the five tools and five events appear. Use **Rescan** after upgrades.
5. *Installing is not subscribing.* In a Work chat or with your dot, ask:
   > Monitor my selected Tern projects. Tell me when a session genuinely needs my input or has a verified failure or completion. Treat idle, unknown, and stale states honestly. Do not answer the coding agents, approve permissions, or take actions for me. Keep updates concise and avoid duplicates.
   - Watch `health`: an active subscription appears under `subscriptions`.
6. Optional: `chatgpt-plugin/` holds a portable manifest and the `tern-dot` skill. Map it to the registered `plugin_asdk_app…` id with `@plugin-creator` (docs: "Create and test a plugin locally with an MCP server") instead of writing `.app.json` by hand.

If events aren't available to the account or path, use **on-demand inspection only** ("Which Tern sessions need me?"). Don't set up recurring automations or another channel as a substitute.

## 8. Live end-to-end checklist (record results in `docs/verification-report.md`)

1. A real Tern session's `ses_…` appears in `tern_list_sessions`.
2. Its transition has a stored `evt_…` (`tern_list_events`).
3. `server/discover` + `events/list` reached the bridge, and a subscription is `active` in `health`.
4. The callback verification succeeded, and a delivery shows as `delivered` (`health.queue.by_status`).
5. The dot shows a concise update for that event.
6. `tern_get_session` agrees with the update.
7. A session in a project outside the subscription's `project_ids` produced nothing.
8. After "stop monitoring", `events/unsubscribe` arrives; the subscription is `unsubscribed` and nothing more is sent.
9. Restart the bridge (and reload the plugin) while a session waits. Expect no duplicate `input_required` and no `completed`.

## 9. Disable, revoke, purge

- Pause exports: set `"export_enabled": false` and restart. Tools still answer; nothing is delivered.
- Revoke ChatGPT: `npm run bridge -- oauth revoke-all`. This revokes tokens and subscriptions and cancels queued items.
- Uninstall data: `npm run bridge -- purge --yes`, then `tern plugin unlink tern-dot-observer`.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `health.status = stale`, `no_observer_seen` | Is the plugin linked and ready? Does `ingest.token` exist? Run **Tern Dot: status** in Tern. |
| Observer toast/log `unauthorized` | The ingest secret changed. Run `tern plugin reload` after `token rotate-ingest`. |
| ChatGPT gets 401 forever | `oauth.enabled`, issuer/resource exact https URLs, and the host in `mcp.allowed_hosts`. Has a pending approval expired (10 min)? |
| ChatGPT errors `-32020` | ChatGPT didn't send the `Mcp-Method`/`Mcp-Name` headers the SDK requires. Record it in compatibility and report it. |
| Subscribe fails `-32015` | `data.reason`: the callback was unreachable (`connection_refused`, `timeout`, `tls_error`) or `challenge_failed`. |
| Deliveries `dead` | `health.losses_last_24h` and `subscriptions.items[].last_error` (category only). |
| Bridge won't start: `EADDRINUSE` | Another instance is running (LaunchAgent?). |
