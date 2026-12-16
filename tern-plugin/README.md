# Tern Dot Observer

A Tern window plugin (`tern-dot-observer`) that watches coding-agent blocks and posts a small,
bounded observation to the local tern-dot bridge at `http://127.0.0.1:47821/v1/observations`.
It is read-only: it lists agents, panes and hosts, and nothing else.

## What it observes

Every poll (default 1000 ms; the bridge may change it) it reads `cx.agents:list()` and sends, per agent:

| Field | Source |
| --- | --- |
| `pane`, `state` | as Tern reports them (raw state string) |
| `program` | allowlisted label from the command's first word: `omp`, `claude`, `codex`, `gemini`, `aider`, `opencode`, else `other`; a null command (a shell running omp) is `omp` |
| `command_hash` | FNV-1a 32 of the command line (of `"shell"` when null) — change detection only |
| `model` | up to 64 bytes |
| `cwd` | local only; the bridge maps it to an opaque project id |
| `delivery_error` | `true` when Tern reports a non-empty delivery error |
| `exit_status` | for exited agents, from `cx.session:panes()` when available |
| `last_message_hash` | FNV-1a 32 of the first 4096 bytes of the last message, waiting agents only |
| `last_message` | only for `waiting_input` agents the bridge's report policy allows; at most 2048 bytes, control characters (except newline) replaced |
| `repo_name`, `git_branch` | basename of `cx.git:repo` root, and the branch. The root path is not sent. Cached about 30 s; the first poll after a new directory may be null |
| finish `turn` | when `agent_finished` fires and policy allows that cwd: last user prompt, last assistant text, up to 8 file paths and 8 short commands from `cx.agents:transcript({last: 40})` (omp only). Otherwise Tern's `last_message` as the assistant text. Absolute paths are reduced to a repo-relative path or a basename |

It also sends `agent_finished` signals (`id`, `pane`, `result`, monotonic time) from a bounded in-memory
queue of 64. `id` is a positive, per-observer-instance monotonic number assigned at capture time, so a
retry keeps the same id and the bridge applies the signal once. The payload also includes an opaque
`scope.key` (hash of connected hosts' kind and name), capability flags, cumulative per-instance
`gap` counters when posts failed or signals were dropped, and how long building the snapshot took.
The bridge stores the last counter totals and records only each increase, so retrying a post does not
double-count a capture gap. This is observation wire contract version 2.

## What it never sends or does

- Raw command lines, pane titles, environment variables, or a full transcript. `capabilities.transcript` means a bounded tail was available, not that the chat was exported.
- Message text, turn excerpts and git identity for cwds the bridge marked `reports: "off"` or listed in `deny_roots`. Until the first policy response, behavior matches the old preview-root opt-in.
- The bearer token in logs, toasts, or `probe.json`.
- Anything to a non-loopback address: `bridge_url` must be `http://127.0.0.1[:port]` or `http://[::1][:port]`; anything else disables the plugin.
- No agent control: it never runs commands, types into panes, starts, stops, interrupts or asks agents.

The bridge's `policy.exclude_programs` is applied here too: agents with an excluded label are not sent.

## Install (later — not done by this repo's setup)

```sh
tern plugin link /path/to/tern-dots/tern-plugin
```

The bridge must be running and its ingest token present before the observer can post; until then it
backs off quietly (up to 30 s between attempts).

## Configuration

Optional `<plugin data dir>/config.json` (`tern.plugin.data`):

```json
{
  "bridge_url": "http://127.0.0.1:47821",
  "token_file": "~/Library/Application Support/tern-dot-bridge/secrets/ingest.token"
}
```

Both keys are optional; the values above are the defaults. The token file is read on every post (at
most 512 bytes, whitespace trimmed), so a rotated token is picked up without a reload. Changes to
`config.json` need a plugin reload. An unreadable `config.json` or a non-loopback `bridge_url` disables
the observer (see the status command).

## Commands

| Palette | Effect |
| --- | --- |
| Tern Dot: status | Toast with role (leader/standby/unknown), paused or disabled state, last error category, age of the last accepted post, queued signals |
| Tern Dot: pause observing | Stops posting and queueing signals in this window (in memory; a reload resumes) |
| Tern Dot: resume observing | Resumes |
| Tern Dot: capability probe | Writes `<data>/probe.json`: agent count, how many agents had each field non-null, raw state values seen, whether `agent_finished` registered, whether `cx.session:panes()` worked, host counts. No cwd, command, model or message text |

## Multiple windows

Each Tern window runs its own copy with a random instance id (`obs_…`). The bridge grants a lease to
one of them (`role = "leader"`), which sends snapshots and signals every `poll_ms`; the others are
`standby` and send only empty heartbeats every `heartbeat_ms`, dropping their signal queues. When the
leader stops, the bridge's lease expires and a standby is promoted on its next heartbeat.

## Limitations

- The signal queue is in memory: signals not yet accepted are lost on plugin reload or window close. Within an observer instance, accepted signal ids and cumulative gap counters are deduplicated durably by the bridge.
- `transcript()` is omp-only. Other programs get `last_message` (last assistant text) and no prompt, files or commands. The plugin does not read omp session files on disk.
- A turn longer than the last 40 messages can omit the user prompt that started it.
- `cx.git:repo` is a local read. A directory that is not a repo, or an agent on a remote host, keeps `repo_name` and `git_branch` null. The working-directory basename is still computed by the bridge from `cwd`.
- State is polled: transitions shorter than one poll interval (e.g. working → idle → working) can be missed; `agent_finished` signals cover finished turns when Tern delivers them.
- At most one request is in flight; each has a 2000 ms timeout, and failures back off exponentially (capped at 30 s). A timed-out request's retained signals keep their ids on retry.
- `exit_status` comes from the window's own panes; exited agents in other sessions may report `null`.
- `wall_ms` has one-second resolution (`os.time()`); ordering uses `mono_ms` and `seq`.

## Development

```sh
npm run test:luau
```

Runs the pinned `luau-analyze` 0.743 in strict mode over `window.luau` and `lib/`, then `tests/*_test.luau`
with the pinned `luau` against a stub `tern`. luau-analyze 0.743 cannot load luau-lsp definition files, so
`scripts/luau-check.ts` converts `tern.d.luau` (generated by `tern plugin types` from Tern 0.9.5) to a plain
Luau prelude: extern types become structural table types, and `Awaitable<T>` callbacks see `cx` as `any`.
Type checking is therefore slightly looser than luau-lsp with the real definitions.
