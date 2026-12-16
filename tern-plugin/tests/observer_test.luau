-- Luau tests for the observer, run by `npm run test:luau` with the pinned `.tools/luau/luau`.
-- A stub `tern` table is passed to observer.install: timers fire only when the test says so, fetch
-- requests wait for the test to answer, and JSON is a token table (encode stores the value, decode returns it),
-- so payloads are inspected as Lua tables before encoding.

local fnv = require("../lib/fnv")
local text = require("../lib/text")
local payload = require("../lib/payload")
local turn = require("../lib/turn")
local observer = require("../lib/observer")

local TOKEN = "test-token-0123456789abcdef"
local HOME = "/Users/t"
local TOKEN_FILE = HOME .. "/Library/Application Support/tern-dot-bridge/secrets/ingest.token"

-- Harness ------------------------------------------------------------------------------------------

local passed, failed = 0, 0
local function test(name: string, fn: () -> ())
	local ok, err = pcall(fn)
	if ok then
		passed += 1
		print("ok - " .. name)
	else
		failed += 1
		print("not ok - " .. name .. ": " .. tostring(err))
	end
end

local function show(v: any): string
	if type(v) == "string" then
		return string.format("%q", v)
	end
	return tostring(v)
end

local function eq(actual: any, expected: any, what: string?)
	if actual ~= expected then
		error(string.format("%s: expected %s, got %s", what or "value", show(expected), show(actual)), 2)
	end
end

local function truthy(v: any, what: string)
	if not v then
		error(what, 2)
	end
end

-- Every string anywhere in `v` (keys and values).
local function strings(v: any, out: { string }?): { string }
	local acc = out or {}
	if type(v) == "string" then
		table.insert(acc, v)
	elseif type(v) == "table" then
		for k, x in v do
			strings(k, acc)
			strings(x, acc)
		end
	end
	return acc
end

local function contains_text(v: any, needle: string): boolean
	for _, s in strings(v) do
		if string.find(s, needle, 1, true) then
			return true
		end
	end
	return false
end

-- Stub tern -----------------------------------------------------------------------------------------

local NULL = setmetatable({}, { __tostring = function()
	return "json.null"
end })

local function harness(opts: { [string]: any }?)
	local o = opts or {}
	local H: any = {
		clock = 1000,
		timers = {},
		requests = {},
		files = { [TOKEN_FILE] = TOKEN .. "\n" },
		handlers = {},
		commands = {},
		toasts = {},
		logs = {},
		agents = {},
		panes = {},
		hosts = { { id = 1, name = "mac", kind = "local", state = "connected" } },
		blobs = {},
		nblob = 0,
	}
	if o.config then
		H.files["/data/config.json"] = o.config
	end
	local function blob(v: any): string
		H.nblob += 1
		local key = "<json#" .. H.nblob .. ">"
		H.blobs[key] = v
		return key
	end
	H.blob = blob

	local T: any = {}
	T.plugin = { id = "tern-dot-observer", name = "Tern Dot Observer", dir = "/plugin", data = "/data" }
	T.runtime = { os = "macos", jit = false }
	T.json = {
		null = NULL,
		array = function(t: any)
			return t or {}
		end,
		encode = function(v: any, _pretty: boolean?)
			return blob(v)
		end,
		decode = function(s: string)
			local v = H.blobs[s]
			if v == nil then
				error("invalid json")
			end
			return v
		end,
	}
	T.now = function()
		return H.clock
	end
	T.getenv = function(name: string)
		if name == "HOME" then
			return HOME
		end
		return nil
	end
	T.timer = function(ms: number, fn: any)
		local t = { due = H.clock + ms, ms = ms, fn = fn, cancelled = false }
		table.insert(H.timers, t)
		return {
			cancel = function(_self: any)
				t.cancelled = true
			end,
		}
	end
	T.fetch = function(url: string, fopts: any, cb: any)
		table.insert(H.requests, { url = url, opts = fopts, cb = cb, body = H.blobs[fopts.body] })
	end
	T.fs = {
		read = function(path: string, max: number?)
			local v = H.files[path]
			if v == nil then
				error("not found: " .. path)
			end
			if max ~= nil and #v > max then
				error("too large")
			end
			return v
		end,
		exists = function(path: string)
			return H.files[path] ~= nil
		end,
		write = function(path: string, s: string)
			H.files[path] = s
		end,
		mkdir = function(_path: string) end,
	}
	local function logger(...: any)
		local parts = {}
		for i = 1, select("#", ...) do
			parts[i] = tostring((select(i, ...)))
		end
		table.insert(H.logs, table.concat(parts, "\t"))
	end
	T.log = { debug = logger, info = logger, warn = logger, error = logger }
	T.on = function(name: string, fn: any)
		if o.reject_agent_finished and name == "agent_finished" then
			error("unknown event `agent_finished`")
		end
		H.handlers[name] = fn
	end
	T.command = function(def: any)
		H.commands[def.title] = def
	end

	H.cx = {
		agents = {
			list = function(_self: any)
				return H.agents
			end,
		},
		session = {
			panes = function(_self: any)
				return H.panes
			end,
		},
		hosts = {
			list = function(_self: any)
				return H.hosts
			end,
		},
		toast = function(_self: any, level: string, msg: string, sub: string?)
			table.insert(H.toasts, { level = level, text = msg, sub = sub })
		end,
	}

	-- Live (not cancelled) timers.
	function H.live(): { any }
		local out = {}
		for _, t in H.timers do
			if not t.cancelled then
				table.insert(out, t)
			end
		end
		return out
	end

	-- Fires the earliest live timer; returns the delay it was scheduled with.
	function H.fire(): number
		local best, at = nil, 0
		for i, t in H.timers do
			if not t.cancelled and (best == nil or t.due < best.due) then
				best, at = t, i
			end
		end
		assert(best ~= nil, "no live timer")
		table.remove(H.timers, at)
		H.clock = math.max(H.clock, best.due)
		best.fn(H.cx)
		return best.ms
	end

	function H.last(): any
		return H.requests[#H.requests]
	end

	function H.respond(req: any, status: number, body: any?, err: string?)
		req.cb({
			status = status,
			headers = {},
			body = if body ~= nil then blob(body) else "",
			error = err,
			timed_out = false,
		}, H.cx)
	end

	function H.ok(req: any, extra: { [string]: any }?)
		local resp: { [string]: any } = {
			accepted = true,
			duplicate = false,
			role = "leader",
			lease_ms = 10000,
			poll_ms = 1000,
			heartbeat_ms = 5000,
			policy = { preview_roots = {}, exclude_programs = {} },
		}
		for k, v in extra or {} do
			resp[k] = v
		end
		H.respond(req, 200, resp)
	end

	function H.signal(pane: number, result: string)
		H.handlers.agent_finished({ pane = pane, result = result }, H.cx)
	end

	local obs = observer.install(T)
	H.T = T
	H.state = obs.state
	return H
end

-- Pure helpers ------------------------------------------------------------------------------------------

test("FNV-1a 32 known vectors", function()
	eq(fnv.hex(""), "811c9dc5", "fnv('')")
	eq(fnv.hex("a"), "e40c292c", "fnv('a')")
	eq(fnv.hex("foobar"), "bf9cf968", "fnv('foobar')")
end)

test("program label mapping", function()
	eq(text.program_label(nil), "omp", "nil command (shell running omp)")
	eq(text.program_label("claude --resume"), "claude")
	eq(text.program_label("/usr/local/bin/Codex exec"), "codex")
	eq(text.program_label("  gemini"), "gemini")
	eq(text.program_label("aider --model x"), "aider")
	eq(text.program_label("opencode"), "opencode")
	eq(text.program_label("omp"), "omp")
	eq(text.program_label("vim notes.md"), "other")
	eq(text.program_label("FOO=1 claude"), "other")
	eq(text.program_label("   "), "unknown")
end)

test("bridge_url loopback enforcement", function()
	eq(text.loopback_url("http://127.0.0.1:47821"), "http://127.0.0.1:47821")
	eq(text.loopback_url("http://127.0.0.1:47821/"), "http://127.0.0.1:47821")
	eq(text.loopback_url("http://[::1]:9000"), "http://[::1]:9000")
	eq(text.loopback_url("http://127.0.0.1"), "http://127.0.0.1")
	eq(text.loopback_url("http://localhost:47821"), nil, "localhost")
	eq(text.loopback_url("https://127.0.0.1:47821"), nil, "https")
	eq(text.loopback_url("http://127.0.0.1.evil.example:80"), nil, "suffix host")
	eq(text.loopback_url("http://127.0.0.1:47821@evil.example"), nil, "userinfo trick")
	eq(text.loopback_url("http://127.0.0.1:47821/path"), nil, "path")
	eq(text.loopback_url("http://10.0.0.1:47821"), nil, "lan")
	eq(text.loopback_url("http://127.0.0.1:99999"), nil, "port range")
end)

test("non-loopback bridge_url or bad config.json disables the observer", function()
	local H = harness({ config = "not json" })
	eq(H.state.disabled, "bad_config", "undecodable config")
	eq(#H.live(), 0, "no timer scheduled when disabled")

	local H2 = harness()
	H2.files["/data/config.json"] = H2.blob({ bridge_url = "http://example.com:47821" })
	H2.timers = {}
	local obs = observer.install(H2.T)
	eq(obs.state.disabled, "non_loopback_url")
	eq(obs.state.url, nil)
	eq(#H2.live(), 0, "no timer scheduled when disabled")
end)

test("custom loopback bridge_url and token_file from config.json", function()
	local H = harness()
	H.files["/data/config.json"] = H.blob({ bridge_url = "http://[::1]:5000/", token_file = "~/tok" })
	H.files[HOME .. "/tok"] = "  other-token-abcdef12\n"
	H.timers = {}
	local obs = observer.install(H.T)
	eq(obs.state.url, "http://[::1]:5000")
	H.fire()
	local req = H.last()
	eq(req.url, "http://[::1]:5000/v1/observations")
	eq(req.opts.headers.Authorization, "Bearer other-token-abcdef12")
end)

test("payload preview: UTF-8 safe cap and control characters", function()
	local s = string.rep("a", 2047) .. "é" .. "tail"
	eq(#text.preview(s, 2048), 2047, "cut before a split UTF-8 sequence")
	eq(text.preview("a\tb\nc\27[31m\0", 100), "a b\nc [31m ", "controls except newline become spaces")
	eq(text.preview("ok\255bad", 100), "ok?bad", "invalid UTF-8 byte replaced")
end)

test("under_root matches on path boundaries only", function()
	truthy(text.under_root("/work/a", "/work/a"), "exact")
	truthy(text.under_root("/work/a/b", "/work/a/"), "child with trailing slash root")
	truthy(not text.under_root("/work/ab", "/work/a"), "sibling prefix")
	truthy(not text.under_root("/work/a/../b", "/work/a"), "dot-dot escape")
	truthy(not text.under_root("/work/a", ""), "empty root")
	truthy(not text.under_root("work/a", "work"), "relative")
end)

test("scope key: connected hosts, order independent, local fallback", function()
	local a = payload.scope_key({
		{ kind = "local", name = "mac", state = "connected" },
		{ kind = "remote", name = "box", state = "connected" },
		{ kind = "remote", name = "gone", state = "failed" },
	})
	local b = payload.scope_key({
		{ kind = "remote", name = "box", state = "connected" },
		{ kind = "local", name = "mac", state = "connected" },
	})
	eq(a, b, "order independent, unconnected ignored")
	eq(a, "scope_" .. fnv.hex("local:mac\nremote:box"))
	eq(payload.scope_key(nil), "scope_" .. fnv.hex("local"))
	eq(payload.scope_key({}), "scope_" .. fnv.hex("local"))
end)

-- Loop -------------------------------------------------------------------------------------------------

test("starts at load with a snapshot; instance id, headers and body shape", function()
	local H = harness()
	eq(#H.live(), 1, "one timer at load")
	eq(H.fire(), 0, "first tick immediately")
	eq(#H.requests, 1)
	local req = H.last()
	eq(req.url, "http://127.0.0.1:47821/v1/observations")
	eq(req.opts.method, "POST")
	eq(req.opts.timeout_ms, 2000)
	eq(req.opts.headers.Authorization, "Bearer " .. TOKEN)
	eq(req.opts.headers["Content-Type"], "application/json")
	eq(req.opts.headers["X-Tern-Dot-Observer"], "1")
	local b = req.body
	eq(b.schema_version, 2)
	eq(b.adapter, "tern-window-agents@1")
	eq(b.kind, "snapshot")
	eq(b.seq, 1)
	truthy(string.match(b.observer.instance, "^obs_[0-9a-f]+$") and #b.observer.instance == 20, "instance id")
	eq(b.observer.plugin_version, "0.2.0")
	eq(b.observer.os, "macos")
	truthy(string.match(b.scope.key, "^scope_[0-9a-f]+$"), "scope key")
	eq(b.gap, NULL, "no gap")
	truthy(type(b.timing) == "table" and b.timing.poll_ms >= 0, "timing measured")
	eq(b.capabilities.agents_list, true)
	eq(b.capabilities.agent_finished, true)
	eq(b.capabilities.transcript, false)
	eq(#b.agents, 0)
	eq(#b.signals, 0)
	truthy(not contains_text(b, TOKEN) and not contains_text(H.logs, TOKEN), "token never in body or logs")
end)

test("never more than one request in flight", function()
	local H = harness()
	H.fire()
	eq(#H.requests, 1)
	-- the only pending timer is the watchdog; firing it gives up on the request without sending another
	eq(#H.live(), 1)
	eq(H.live()[1].ms, 7000, "watchdog delay")
	local first = H.last()
	H.fire()
	eq(#H.requests, 1, "watchdog does not send")
	eq(H.state.last_error, "no_callback")
	-- a late answer to the abandoned request is ignored
	H.ok(first)
	eq(H.state.last_accepted, nil, "late response ignored")
	eq(#H.live(), 1)
	H.fire()
	eq(#H.requests, 2)
	H.ok(H.last())
	eq(#H.live(), 1, "single timer chain")
	eq(H.live()[1].ms, 1000)
end)

test("lost acknowledgement retries stable signal ids and later captures advance them", function()
	local H = harness()
	H.signal(1, "done")
	H.fire()
	local first = H.last()
	eq(first.body.signals[1].id, 1)
	H.fire() -- watchdog abandons the request
	H.ok(first)
	eq(#H.state.queue, 1, "late acceptance is ignored")
	H.fire()
	local retry = H.last()
	eq(retry.body.seq, 2)
	eq(retry.body.signals[1].id, 1, "retry keeps the captured id")
	H.ok(retry)
	eq(#H.state.queue, 0, "accepted retry removes the signal")
	H.signal(2, "failed")
	eq(H.state.queue[1].id, 2, "new capture has a higher id")
end)

test("backoff on transport error and on HTTP 500, capped at 30000", function()
	local H = harness()
	H.fire()
	H.respond(H.last(), 0, nil, "connection refused")
	eq(H.state.last_error, "transport")
	eq(H.live()[1].ms, 2000)
	H.fire()
	H.respond(H.last(), 500, { error = "boom" })
	eq(H.state.last_error, "http_500")
	eq(H.live()[1].ms, 4000)
	H.fire()
	H.respond(H.last(), 401, nil)
	eq(H.state.last_error, "auth")
	eq(H.live()[1].ms, 8000)
	for _ = 1, 5 do
		H.fire()
		H.respond(H.last(), 503, nil)
	end
	eq(H.live()[1].ms, 30000, "cap")
	H.fire()
	H.ok(H.last())
	eq(H.live()[1].ms, 1000, "reset after success")
	eq(H.state.failures, 0)
end)

test("2xx with an unparseable body counts as a failure", function()
	local H = harness()
	H.fire()
	H.last().cb({ status = 200, headers = {}, body = "not json", timed_out = false }, H.cx)
	eq(H.state.last_error, "bad_response")
	eq(H.live()[1].ms, 2000)
end)

test("standby sends heartbeats every heartbeat_ms and drops its queue", function()
	local H = harness()
	H.fire()
	H.signal(4, "done")
	H.ok(H.last(), { role = "standby", heartbeat_ms = 5000 })
	eq(#H.state.queue, 0, "standby dropped its queue")
	eq(H.live()[1].ms, 5000)
	H.agents = { { pane = 1, state = "working", command = "claude", cwd = "/w" } }
	H.fire()
	local b = H.last().body
	eq(b.kind, "heartbeat")
	eq(#b.agents, 0)
	eq(#b.signals, 0)
	H.ok(H.last(), { role = "leader" })
	eq(H.live()[1].ms, 1000)
	H.fire()
	eq(H.last().body.kind, "snapshot")
	eq(#H.last().body.agents, 1)
end)

test("signals stay queued until an accepted (or duplicate) response", function()
	local H = harness()
	H.signal(1, "done")
	H.signal(2, "failed")
	H.signal(3, "bogus")
	eq(#H.state.queue, 2, "unknown results ignored")
	H.fire()
	local b = H.last().body
	eq(#b.signals, 2)
	eq(b.signals[1].id, 1)
	eq(b.signals[2].id, 2)
	eq(b.signals[1].pane, 1)
	eq(b.signals[1].result, "done")
	eq(b.signals[1].mono_ms, 1000)
	H.respond(H.last(), 500, nil)
	eq(#H.state.queue, 2, "kept after failure")
	H.fire()
	b = H.last().body
	eq(#b.signals, 2, "resent")
	eq(b.signals[1].id, 1, "first id stable on retry")
	eq(b.signals[2].id, 2, "second id stable on retry")
	eq(b.gap.failed_posts, 1)
	eq(b.gap.dropped_signals, 0)
	truthy(type(b.gap.since_mono_ms) == "number", "gap since")
	H.signal(9, "exited") -- arrives while the post is in flight
	H.ok(H.last(), { accepted = false, duplicate = false })
	eq(#H.state.queue, 3, "kept when neither accepted nor duplicate")
	H.fire()
	eq(#H.last().body.signals, 3)
	H.ok(H.last(), { accepted = false, duplicate = true })
	eq(#H.state.queue, 0, "removed on duplicate")
	H.fire()
	eq(H.last().body.gap.failed_posts, 1, "cumulative gap remains after acceptance")
end)

test("signal arriving mid-flight survives the acceptance of the earlier batch", function()
	local H = harness()
	H.signal(1, "done")
	H.fire()
	H.signal(2, "closed")
	H.ok(H.last())
	eq(#H.state.queue, 1)
	eq(H.state.queue[1].pane, 2)
end)

test("queue overflow increments dropped_signals and reports a gap", function()
	local H = harness()
	for i = 1, 70 do
		H.signal(i, "done")
	end
	eq(#H.state.queue, 64)
	eq(H.state.dropped, 6)
	H.fire()
	local b = H.last().body
	eq(#b.signals, 64)
	eq(b.gap.dropped_signals, 6)
	eq(b.gap.failed_posts, 0)
	H.ok(H.last())
	eq(H.state.dropped, 6, "dropped count is cumulative")
	H.fire()
	eq(H.last().body.gap.dropped_signals, 6)
end)

test("preview only for waiting agents under policy preview roots", function()
	local H = harness()
	H.fire()
	H.ok(H.last(), { policy = { preview_roots = { "/work/ok" }, exclude_programs = {} } })
	H.agents = {
		{ pane = 1, state = "waiting_input", command = "claude", cwd = "/work/ok/proj", last_message = "Proceed?\27[0m" },
		{ pane = 2, state = "waiting_input", command = "claude", cwd = "/work/okish", last_message = "secret plan" },
		{ pane = 3, state = "working", command = "claude", cwd = "/work/ok", last_message = "half done" },
		{ pane = 4, state = "idle", command = "claude", cwd = "/work/ok", last_message = "done text" },
	}
	H.fire()
	local a = H.last().body.agents
	eq(a[1].last_message, "Proceed? [0m")
	eq(a[1].last_message_hash, fnv.hex("Proceed?\27[0m"))
	eq(a[2].last_message, NULL, "outside root")
	eq(a[2].last_message_hash, fnv.hex("secret plan"), "hash still sent while waiting")
	eq(a[3].last_message, NULL, "not waiting")
	eq(a[3].last_message_hash, NULL)
	eq(a[4].last_message, NULL)
	truthy(not contains_text(H.last().body, "secret plan"), "no text outside roots")
	truthy(not contains_text(H.last().body, "half done"), "no text while working")
end)

test("no preview at all before the bridge provides preview roots", function()
	local H = harness()
	H.agents = { { pane = 1, state = "waiting_input", command = "claude", cwd = "/", last_message = "hello" } }
	H.fire()
	eq(H.last().body.agents[1].last_message, NULL)
end)

test("raw command, titles and env never leave; label, hash and nulls do", function()
	local H = harness()
	local cmd = "claude --api-key SECRET123 --title Private"
	H.agents = {
		{ pane = 7, state = "working", command = cmd, model = string.rep("m", 80), cwd = "/w", title = "TitleX", env = { K = "EnvX" } },
		{ pane = 8, state = "idle", command = NULL, model = NULL, cwd = "/w", last_message = NULL, delivery_error = NULL },
		{ pane = 9, state = "idle", command = "codex", cwd = "/w", delivery_error = "omp needs updating" },
		{ pane = 10, state = "idle", command = "codex", cwd = "/w", delivery_error = "" },
	}
	H.fire()
	local body = H.last().body
	for _, needle in { "SECRET123", "--api-key", cmd, "TitleX", "EnvX" } do
		truthy(not contains_text(body, needle), "leaked " .. needle)
	end
	local a = body.agents
	eq(a[1].program, "claude")
	eq(a[1].command_hash, fnv.hex(cmd))
	eq(#a[1].model, 64, "model capped")
	eq(a[1].cwd, "/w")
	eq(a[1].delivery_error, false)
	eq(a[2].program, "omp", "null command means omp")
	eq(a[2].command_hash, fnv.hex("shell"))
	eq(a[2].model, NULL)
	eq(a[2].delivery_error, false)
	eq(a[3].delivery_error, true)
	eq(a[4].delivery_error, false)
	local keys = {}
	for k in a[1] do
		table.insert(keys, k)
	end
	table.sort(keys)
	eq(
		table.concat(keys, ","),
		"command_hash,cwd,delivery_error,exit_status,git_branch,last_message,last_message_hash,model,pane,program,repo_name,state"
	)
end)

test("exclude_programs policy drops agents in the observer", function()
	local H = harness()
	H.fire()
	H.ok(H.last(), { policy = { preview_roots = {}, exclude_programs = { "aider" } } })
	H.agents = { { pane = 1, state = "idle", command = "aider" }, { pane = 2, state = "idle", command = "claude" } }
	H.fire()
	eq(#H.last().body.agents, 1)
	eq(H.last().body.agents[1].pane, 2)
end)

test("exit_status from cx.session:panes() only for exited agents", function()
	local H = harness()
	H.agents = {
		{ pane = 5, state = "exited", command = "claude", cwd = "/w" },
		{ pane = 6, state = "idle", command = "claude", cwd = "/w" },
	}
	H.panes = { { pane = 5, exited = 3 }, { pane = 6, exited = 1 } }
	H.fire()
	local b = H.last().body
	eq(b.agents[1].exit_status, 3)
	eq(b.agents[2].exit_status, NULL, "not exited")
	eq(H.state.caps.exit_status, true)
end)

test("agent_finished rejected by Tern sets the capability false", function()
	local H = harness({ reject_agent_finished = true })
	eq(H.state.caps.agent_finished, false)
	H.fire()
	eq(H.last().body.capabilities.agent_finished, false)
end)

test("agents list failure posts nothing and backs off", function()
	local H = harness()
	H.cx.agents.list = function()
		error("boom")
	end
	H.fire()
	eq(#H.requests, 0)
	eq(H.state.last_error, "agents_list")
	eq(H.live()[1].ms, 2000)
end)

test("missing token: no request, backoff", function()
	local H = harness()
	H.files[TOKEN_FILE] = nil
	H.fire()
	eq(#H.requests, 0)
	eq(H.state.last_error, "no_token")
	eq(#H.live(), 1)
end)

test("pause and resume commands", function()
	local H = harness()
	H.commands["Tern Dot: pause observing"].run(H.cx)
	H.signal(1, "done")
	eq(#H.state.queue, 0, "paused: signals ignored")
	H.fire()
	eq(#H.requests, 0, "paused: no requests")
	eq(#H.live(), 1, "loop alive while paused")
	H.commands["Tern Dot: resume observing"].run(H.cx)
	H.fire()
	eq(#H.requests, 1)
end)

test("status toast has no secrets; probe writes counts only", function()
	local H = harness()
	H.agents = {
		{ pane = 1, state = "waiting_input", command = "claude --key K9", model = "m", cwd = "/secret/dir", last_message = "msg text" },
	}
	H.panes = { { pane = 1 } }
	H.fire()
	H.ok(H.last())
	H.commands["Tern Dot: status"].run(H.cx)
	local t = H.toasts[#H.toasts]
	eq(t.text, "Tern Dot: leader")
	truthy(string.find(t.sub, "last accepted: 0s ago", 1, true) ~= nil, "status sub: " .. tostring(t.sub))
	truthy(not contains_text(H.toasts, TOKEN), "no token in toast")
	H.commands["Tern Dot: capability probe"].run(H.cx)
	local probe = H.blobs[H.files["/data/probe.json"]]
	eq(probe.agents, 1)
	eq(probe.non_null.cwd, 1)
	eq(probe.non_null.last_message, 1)
	eq(probe.states[1], "waiting_input")
	eq(probe.agent_finished_registered, true)
	eq(probe.hosts, 1)
	eq(probe.panes_lookup_ok, true)
	for _, needle in { "/secret/dir", "msg text", "K9", TOKEN } do
		truthy(not contains_text(probe, needle), "probe leaked " .. needle)
	end
end)

test("detail_allowed: all except deny roots, opt_in is roots only", function()
	eq(text.detail_allowed("/work/any", "all", {}, {}), true)
	eq(text.detail_allowed("/work/secret/proj", "all", {}, { "/work/secret" }), false)
	eq(text.detail_allowed("/work/secret/keep", "all", { "/work/secret/keep" }, { "/work/secret" }), true, "explicit preview root wins")
	eq(text.detail_allowed("/work/ok/proj", "opt_in", { "/work/ok" }, {}), true)
	eq(text.detail_allowed("/elsewhere", "opt_in", { "/work/ok" }, {}), false)
	eq(text.detail_allowed("/work/any", "off", {}, {}), false)
	eq(text.detail_allowed(nil, "all", {}, {}), false)
end)

test("turn excerpt keeps a prompt, assistant text, files and a short command", function()
	local ex = turn.excerpt({
		{ role = "user", text = "Add a health field", tools = {} },
		{
			role = "assistant",
			text = "Updated the bridge health report.",
			tools = {
				{ name = "bash", text = "npm test\nmore" },
				{ name = "edit", target = "/Users/someone/src/repo/bridge/src/health.ts" },
				{ name = "read", target = "README.md" },
			},
		},
	}, nil, "/Users/someone/src/repo")
	eq(ex.source, "transcript")
	eq(ex.prompt, "Add a health field")
	eq(ex.assistant, "Updated the bridge health report.")
	eq(ex.commands[1], "npm test")
	eq(ex.files[1], "bridge/src/health.ts")
	eq(#ex.files, 1, "read tools are not files touched")
	truthy(not contains_text(ex, "/Users/someone"), "home directory stripped")
end)

test("turn excerpt falls back to last_message when the transcript is empty", function()
	local ex = turn.excerpt({}, "Finished the migration.", nil)
	eq(ex.source, "last_message")
	eq(ex.assistant, "Finished the migration.")
	eq(ex.prompt, nil)
end)

test("reports all sends the waiting question outside preview roots, except deny roots", function()
	local H = harness()
	H.fire()
	H.ok(H.last(), { policy = { preview_roots = {}, deny_roots = { "/work/no" }, exclude_programs = {}, reports = "all" } })
	H.agents = {
		{ pane = 1, state = "waiting_input", command = "omp", cwd = "/repos/demo", last_message = "Ship it?" },
		{ pane = 2, state = "waiting_input", command = "omp", cwd = "/work/no/app", last_message = "secret question" },
	}
	H.fire()
	local a = H.last().body.agents
	eq(a[1].last_message, "Ship it?")
	eq(a[2].last_message, NULL)
	truthy(not contains_text(H.last().body, "secret question"), "denied root text stays in Tern")
end)

test("git repo basename and branch are attached; the git root is not a separate field", function()
	local H = harness()
	H.fire()
	H.ok(H.last(), { policy = { preview_roots = {}, deny_roots = {}, exclude_programs = {}, reports = "all" } })
	local calls = 0
	H.cx.git = {
		repo = function(_self: any, path: string)
			calls += 1
			eq(path, "/repos/demo/pkg")
			return {
				next = function(_aw: any, fn: any)
					fn({ root = "/repos/demo", branch = "feature/reports" }, nil, H.cx)
				end,
			}
		end,
	}
	H.agents = { { pane = 1, state = "working", command = NULL, cwd = "/repos/demo/pkg" } }
	H.fire()
	local a = H.last().body.agents[1]
	eq(calls, 1)
	eq(a.repo_name, "demo")
	eq(a.git_branch, "feature/reports")
	eq(a.cwd, "/repos/demo/pkg", "cwd is still local to the bridge")
	eq(a.root, nil, "git root is not its own field")
	eq(H.last().body.capabilities.git_repo, true)
end)

test("a finished omp turn carries a redacted excerpt once policy allows it", function()
	local H = harness()
	H.fire()
	H.ok(H.last(), { policy = { preview_roots = {}, deny_roots = {}, exclude_programs = {}, reports = "all" } })
	H.cx.agents.transcript = function(_self: any, pane: number, opts: any)
		eq(pane, 4)
		eq(opts.last, 40)
		return {
			{ role = "user", text = "Rename the label", tools = {} },
			{ role = "assistant", text = "Renamed it.", tools = { { name = "edit", target = "src/label.ts" } } },
		}
	end
	H.agents = { { pane = 4, state = "idle", command = NULL, cwd = "/repos/demo", last_message = "Renamed it." } }
	H.signal(4, "done")
	H.fire()
	local sig = H.last().body.signals[1]
	eq(sig.result, "done")
	eq(sig.turn.source, "transcript")
	eq(sig.turn.prompt, "Rename the label")
	eq(sig.turn.assistant, "Renamed it.")
	eq(sig.turn.files[1], "src/label.ts")
	eq(H.last().body.capabilities.transcript, true)
end)

test("a raising tick keeps the loop alive", function()
	local H = harness()
	H.cx.hosts.list = function()
		error("hosts down")
	end
	H.T.json.encode = function()
		error("encode exploded")
	end
	H.fire()
	eq(#H.requests, 0)
	eq(#H.live(), 1, "rescheduled")
end)

print(string.format("%d passed, %d failed", passed, failed))
if failed > 0 then
	error(string.format("%d luau test(s) failed", failed))
end
