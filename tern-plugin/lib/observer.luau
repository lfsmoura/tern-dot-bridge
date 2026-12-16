--!strict
-- The observer loop: polls cx.agents:list() and posts ObservationBody to the local bridge.
-- Read-only: it lists agents, panes and hosts, reads a bounded omp transcript tail when a turn
-- finishes, and reads git repo metadata. It never runs commands, types into panes, interrupts agents,
-- or sends a full transcript. `install` takes the `tern` table so tests can pass a stub.

local payload = require("./payload")
local text = require("./text")
local turnlib = require("./turn")
local fnv = require("./fnv")

local observer = {}

observer.VERSION = "0.2.0"
observer.DEFAULT_URL = "http://127.0.0.1:47821"
observer.PATH = "/v1/observations"
observer.TIMEOUT_MS = 2000
observer.WATCHDOG_MS = 5000
observer.MAX_BACKOFF_MS = 30000
observer.QUEUE_MAX = 64
observer.DEFAULT_POLL_MS = 1000
observer.DEFAULT_HEARTBEAT_MS = 5000
observer.GIT_TTL_MS = 30000
observer.GIT_LOOKUPS_PER_TICK = 4
observer.TRANSCRIPT_LAST = 40

type Tern = typeof(tern)

export type Pending = { id: number, signals: number }

export type GitCache = { repo_name: string?, branch: string?, root: string?, at: number }

export type State = {
	instance: string,
	url: string?,
	token_file: string?,
	disabled: string?,
	paused: boolean,
	role: string,
	poll_ms: number,
	heartbeat_ms: number,
	failures: number,
	failed_posts: number,
	dropped: number,
	gap_since: number?,
	seq: number,
	next_signal_id: number,
	queue: { payload.Signal },
	pending: Pending?,
	preview_roots: { string },
	deny_roots: { string },
	reports: string,
	policy_seen: boolean,
	git: { [string]: GitCache },
	git_pending: { [string]: boolean },
	exclude: { [string]: boolean },
	last_error: string?,
	last_accepted: number?,
	timing_last: number?,
	timing_max: number,
	caps: { agents_list: boolean, agent_finished: boolean, transcript: boolean, exit_status: boolean, git_repo: boolean },
}

local RESULTS: { [string]: boolean } = { done = true, failed = true, exited = true, closed = true }

local function clamp(v: any, lo: number, hi: number, fallback: number): number
	if type(v) ~= "number" or v ~= v then
		return fallback
	end
	return math.clamp(math.floor(v), lo, hi)
end

local function new_instance(T: Tern): string
	math.randomseed(fnv.number(tostring({}) .. ":" .. tostring(T.now()) .. ":" .. tostring(os.time())))
	local parts = {}
	for i = 1, 4 do
		parts[i] = string.format("%04x", math.random(0, 0xFFFF))
	end
	return "obs_" .. table.concat(parts)
end

-- Bridge URL and token file from `<data>/config.json` (optional). Sets `s.disabled` on a refused config.
local function load_config(T: Tern, s: State)
	local cfg: any = {}
	local path = T.plugin.data .. "/config.json"
	local exists = false
	pcall(function()
		exists = T.fs.exists(path)
	end)
	if exists then
		local ok, decoded = pcall(function()
			return T.json.decode(T.fs.read(path, 65536))
		end)
		if not ok or type(decoded) ~= "table" then
			s.disabled = "bad_config"
			return
		end
		cfg = decoded
	end

	local url = text.loopback_url(text.str(cfg.bridge_url) or observer.DEFAULT_URL)
	if url == nil then
		s.disabled = "non_loopback_url"
		return
	end
	s.url = url

	local home = T.getenv("HOME")
	local file = text.str(cfg.token_file)
	if file == nil and home ~= nil then
		file = home .. "/Library/Application Support/tern-dot-bridge/secrets/ingest.token"
	elseif file ~= nil and string.sub(file, 1, 2) == "~/" and home ~= nil then
		file = home .. string.sub(file, 2)
	end
	if file ~= nil and string.sub(file, 1, 1) == "/" then
		s.token_file = file
	end
end

function observer.install(T: Tern)
	local env: payload.Env = {
		null = T.json.null,
		array = function(t: { any }?): { any }
			return T.json.array(t or {})
		end,
	}

	local s: State = {
		instance = new_instance(T),
		url = nil,
		token_file = nil,
		disabled = nil,
		paused = false,
		role = "unknown",
		poll_ms = observer.DEFAULT_POLL_MS,
		heartbeat_ms = observer.DEFAULT_HEARTBEAT_MS,
		failures = 0,
		failed_posts = 0,
		dropped = 0,
		gap_since = nil,
		seq = 0,
		next_signal_id = 1,
		queue = {},
		pending = nil,
		preview_roots = {},
		deny_roots = {},
		reports = "opt_in",
		policy_seen = false,
		git = {},
		git_pending = {},
		exclude = {},
		last_error = nil,
		last_accepted = nil,
		timing_last = nil,
		timing_max = 0,
		caps = { agents_list = true, agent_finished = false, transcript = false, exit_status = false, git_repo = false },
	}
	load_config(T, s)
	if s.disabled ~= nil then
		T.log.warn("tern-dot-observer disabled:", s.disabled)
	end

	local handle: TimerHandle? = nil
	local tick: (cx: WindowCx?) -> ()

	-- The single timer chain: at most one pending tick at any time.
	local function schedule(ms: number)
		if handle ~= nil then
			pcall(function()
				(handle :: TimerHandle):cancel()
			end)
		end
		handle = T.timer(ms, tick)
	end

	local function fail(category: string)
		s.failures += 1
		s.failed_posts += 1
		s.gap_since = s.gap_since or T.now()
		s.last_error = category
		schedule(math.min(observer.MAX_BACKOFF_MS, s.poll_ms * 2 ^ s.failures))
	end

	local function read_token(): (string?, string?)
		local file = s.token_file
		if file == nil then
			return nil, "no_token_file"
		end
		local ok, raw = pcall(T.fs.read, file, 512)
		if not ok or type(raw) ~= "string" then
			return nil, "no_token"
		end
		local token = text.trim(raw)
		if not text.valid_token(token) then
			return nil, "bad_token"
		end
		return token, nil
	end

	local function read_roots(raw: any, into: { string })
		if type(raw) ~= "table" then
			return
		end
		for _, r in raw do
			if type(r) == "string" and #into < 64 then
				table.insert(into, r)
			end
		end
	end

	-- Fire at most a few cx.git:repo lookups per tick. Results land in s.git for a later poll;
	-- a synchronous test stub fills the cache before the rows are built.
	local function consider_git(cx: WindowCx, cwd: string, budget: { n: number })
		if not text.detail_allowed(cwd, s.reports, s.preview_roots, s.deny_roots) then
			return
		end
		local cached = s.git[cwd]
		if cached ~= nil and T.now() - cached.at < observer.GIT_TTL_MS then
			return
		end
		if s.git_pending[cwd] or budget.n >= observer.GIT_LOOKUPS_PER_TICK then
			return
		end
		if type((cx :: any).git) ~= "table" or type(((cx :: any).git :: any).repo) ~= "function" then
			return
		end
		s.caps.git_repo = true
		budget.n += 1
		s.git_pending[cwd] = true
		local ok, awaitable = pcall(function()
			return cx.git:repo(cwd)
		end)
		if not ok or type(awaitable) ~= "table" or type((awaitable :: any).next) ~= "function" then
			s.git_pending[cwd] = nil
			s.git[cwd] = { repo_name = nil, branch = nil, root = nil, at = T.now() }
			return
		end
		awaitable:next(function(result: GitRepo?, _err: string?)
			s.git_pending[cwd] = nil
			local root = if result ~= nil then text.str(result.root) else nil
			local branch = if result ~= nil then text.str(result.branch) else nil
			local branch_name = if branch ~= nil then text.one_line(branch, 80) else nil
			if branch_name ~= nil and string.find(branch_name, "..", 1, true) then
				branch_name = nil
			end
			s.git[cwd] = {
				repo_name = if root ~= nil then text.basename(root) else nil,
				branch = branch_name,
				root = root,
				at = T.now(),
			}
		end)
	end

	local function fill_turns(cx: WindowCx, list: { any })
		local by_pane: { [number]: any } = {}
		for _, raw in list do
			if type(raw) == "table" and type(raw.pane) == "number" then
				by_pane[raw.pane] = raw
			end
		end
		local has_transcript = type((cx.agents :: any).transcript) == "function"
		if has_transcript then
			s.caps.transcript = true
		end
		for _, sig in s.queue do
			if sig.turn == nil and s.policy_seen then
				local raw = by_pane[sig.pane]
				local cwd = if type(raw) == "table" then text.str(raw.cwd) else nil
				if not text.detail_allowed(cwd, s.reports, s.preview_roots, s.deny_roots) then
					sig.turn = turnlib.empty()
				else
					local messages: any = nil
					if has_transcript then
						local ok, result = pcall(function()
							return cx.agents:transcript(sig.pane, { last = observer.TRANSCRIPT_LAST })
						end)
						if ok and type(result) == "table" then
							messages = result
						end
					end
					local root: string? = nil
					if cwd ~= nil and s.git[cwd] ~= nil then
						root = s.git[cwd].root
					end
					local last = if type(raw) == "table" then text.str(raw.last_message) else nil
					sig.turn = turnlib.excerpt(messages, last, root)
				end
			end
		end
	end

	local function snapshot(cx: WindowCx): { payload.Row }?
		local ok, list = pcall(function()
			return cx.agents:list()
		end)
		if not ok or type(list) ~= "table" then
			return nil
		end
		if type((cx.agents :: any).transcript) == "function" then
			s.caps.transcript = true
		end
		local exited: { [number]: number }? = nil
		for _, a in list :: { any } do
			if type(a) == "table" and a.state == "exited" then
				local pok, panes = pcall(function()
					return cx.session:panes()
				end)
				if pok and type(panes) == "table" then
					s.caps.exit_status = true
					local map: { [number]: number } = {}
					for _, p in panes :: { any } do
						if type(p) == "table" and type(p.pane) == "number" and type(p.exited) == "number" then
							map[p.pane] = p.exited
						end
					end
					exited = map
				end
				break
			end
		end
		local budget = { n = 0 }
		for _, a in list :: { any } do
			if type(a) == "table" then
				local cwd = text.str(a.cwd)
				if cwd ~= nil then
					consider_git(cx, cwd, budget)
				end
			end
		end
		local git: { [string]: { repo_name: string?, branch: string? } } = {}
		for cwd, info in s.git do
			git[cwd] = { repo_name = info.repo_name, branch = info.branch }
		end
		fill_turns(cx, list :: { any })
		return payload.agents(list, {
			exited = exited,
			preview_roots = s.preview_roots,
			deny_roots = s.deny_roots,
			reports = s.reports,
			exclude = s.exclude,
			git = git,
		}, env)
	end

	local function scope_key(cx: WindowCx): string
		local ok, hosts = pcall(function()
			return cx.hosts:list()
		end)
		return payload.scope_key(if ok then hosts else nil)
	end

	local function apply(req: Pending, resp: any)
		s.failures = 0
		s.role = if resp.role == "standby" then "standby" else "leader"
		s.poll_ms = clamp(resp.poll_ms, 250, 60000, s.poll_ms)
		s.heartbeat_ms = clamp(resp.heartbeat_ms, 1000, 300000, s.heartbeat_ms)
		local policy = resp.policy
		if type(policy) == "table" then
			local roots: { string } = {}
			read_roots(policy.preview_roots, roots)
			s.preview_roots = roots
			local denied: { string } = {}
			read_roots(policy.deny_roots, denied)
			s.deny_roots = denied
			local mode = text.str(policy.reports)
			if mode == "all" or mode == "off" or mode == "opt_in" then
				s.reports = mode
			end
			s.policy_seen = true
			local exclude: { [string]: boolean } = {}
			if type(policy.exclude_programs) == "table" then
				for _, p in policy.exclude_programs do
					if type(p) == "string" then
						exclude[p] = true
					end
				end
			end
			s.exclude = exclude
		end
		if resp.accepted == true or resp.duplicate == true then
			for _ = 1, math.min(req.signals, #s.queue) do
				table.remove(s.queue, 1)
			end
			s.last_accepted = T.now()
		else
			s.last_error = "not_accepted"
		end
		if s.role == "standby" then
			-- The leader reports signals; a standby's queue would only duplicate them.
			-- Signal ids and cumulative gap counters remain monotonic for this instance.
			table.clear(s.queue)
		end
		schedule(if s.role == "standby" then s.heartbeat_ms else s.poll_ms)
	end

	local function on_response(req: Pending, r: any)
		if type(r) ~= "table" then
			fail("transport")
			return
		end
		if r.error ~= nil and r.error ~= T.json.null then
			fail(if r.timed_out == true then "timeout" else "transport")
			return
		end
		local status = r.status
		if type(status) ~= "number" or status < 200 or status > 299 then
			if status == 401 or status == 403 then
				fail("auth")
			elseif type(status) == "number" then
				fail("http_" .. tostring(math.floor(status)))
			else
				fail("transport")
			end
			return
		end
		local ok, resp = pcall(T.json.decode, if type(r.body) == "string" then r.body else "")
		if not ok or type(resp) ~= "table" or type(resp.accepted) ~= "boolean" or type(resp.role) ~= "string" then
			fail("bad_response")
			return
		end
		apply(req, resp)
	end

	local function send(cx: WindowCx)
		local token, why = read_token()
		if token == nil then
			fail(why or "no_token")
			return
		end
		local kind = if s.role == "standby" then "heartbeat" else "snapshot"
		local agents: { payload.Row } = {}
		local signals: { payload.Signal } = {}
		if kind == "snapshot" then
			local t0 = T.now()
			local rows = snapshot(cx)
			if rows == nil then
				fail("agents_list")
				return
			end
			agents = rows :: { payload.Row }
			for i = 1, math.min(#s.queue, 256) do
				table.insert(signals, s.queue[i])
			end
			local dt = T.now() - t0
			s.timing_last = dt
			s.timing_max = math.max(s.timing_max, dt)
		end
		local gap: payload.Gap? = nil
		if s.dropped > 0 or s.failed_posts > 0 then
			gap = { dropped_signals = s.dropped, failed_posts = s.failed_posts, since_mono_ms = s.gap_since }
		end
		local timing: payload.Timing? = nil
		if s.timing_last ~= nil then
			timing = { poll_ms = s.timing_last :: number, max_poll_ms = s.timing_max }
		end
		s.seq += 1
		local body = payload.body({
			instance = s.instance,
			plugin_version = observer.VERSION,
			os = T.runtime.os,
			scope_key = scope_key(cx),
			seq = s.seq,
			kind = kind,
			wall_ms = os.time() * 1000,
			mono_ms = T.now(),
			capabilities = s.caps,
			agents = agents,
			signals = signals,
			gap = gap,
			timing = timing,
		}, env)
		local req: Pending = { id = s.seq, signals = #signals }
		s.pending = req
		local ok = pcall(function()
			T.fetch(s.url :: string .. observer.PATH, {
				method = "POST",
				headers = {
					["Authorization"] = "Bearer " .. (token :: string),
					["Content-Type"] = "application/json",
					["X-Tern-Dot-Observer"] = "1",
				},
				body = T.json.encode(body),
				timeout_ms = observer.TIMEOUT_MS,
			}, function(r: FetchResult, _rcx: WindowCx?)
				if s.pending ~= req then
					return -- answered late, after the watchdog gave up on it
				end
				s.pending = nil
				local rok, err = pcall(on_response, req, r)
				if not rok then
					T.log.warn("tern-dot-observer response handling failed:", err)
					fail("internal")
				end
			end)
		end)
		if not ok then
			s.pending = nil
			fail("request")
			return
		end
		-- The pending tick doubles as a watchdog for a callback that never comes.
		if s.pending == req then
			schedule(observer.TIMEOUT_MS + observer.WATCHDOG_MS)
		end
	end

	tick = function(cx: WindowCx?)
		handle = nil
		local ok, err = pcall(function()
			if s.pending ~= nil then
				s.pending = nil
				fail("no_callback")
				return
			end
			if s.disabled ~= nil then
				return -- refused config: never request; a reload re-reads it
			end
			if s.paused or cx == nil then
				schedule(s.poll_ms)
				return
			end
			send(cx :: WindowCx)
		end)
		if not ok then
			s.pending = nil
			T.log.warn("tern-dot-observer tick failed:", err)
			s.last_error = "internal"
		end
		if handle == nil and s.pending == nil and s.disabled == nil then
			schedule(math.min(observer.MAX_BACKOFF_MS, s.poll_ms * 2 ^ math.max(1, s.failures)))
		end
		-- Diagnostics without secrets or agent data: what this window's observer is doing.
		pcall(function()
			T.fs.write(T.plugin.data .. "/state.json", T.json.encode({
				instance = s.instance,
				role = s.role,
				seq = s.seq,
				failures = s.failures,
				last_error = s.last_error or T.json.null,
				pending = s.pending ~= nil,
				paused = s.paused,
				disabled = s.disabled or T.json.null,
				wall = os.time(),
			}))
		end)
	end

	local function on_finished(ev: any)
		if s.paused or type(ev) ~= "table" or type(ev.pane) ~= "number" or type(ev.result) ~= "string" then
			return
		end
		if not RESULTS[ev.result] then
			return
		end
		if #s.queue >= observer.QUEUE_MAX then
			s.dropped += 1
			s.gap_since = s.gap_since or T.now()
			return
		end
		local signal: payload.Signal = { id = s.next_signal_id, pane = ev.pane :: number, result = ev.result :: string, mono_ms = T.now(), turn = nil }
		s.next_signal_id += 1
		table.insert(s.queue, signal)
	end

	local function status(cx: WindowCx)
		local head = "Tern Dot: " .. (if s.disabled ~= nil then "disabled" elseif s.paused then "paused" else s.role)
		local age = "never"
		if s.last_accepted ~= nil then
			age = string.format("%ds ago", math.floor((T.now() - (s.last_accepted :: number)) / 1000))
		end
		local sub = string.format(
			"last error: %s · last accepted: %s · queued signals: %d",
			s.disabled or s.last_error or "none",
			age,
			#s.queue
		)
		cx:toast(if s.disabled ~= nil or s.failures > 0 then "error" else "info", head, sub)
	end

	-- Counts and shapes only: no cwd, command, model or message text.
	local function probe(cx: WindowCx)
		local out: { [string]: any } = {
			agents = 0,
			agents_list_ok = false,
			non_null = { command = 0, model = 0, cwd = 0, last_message = 0, delivery_error = 0 },
			states = env.array(),
			agent_finished_registered = s.caps.agent_finished,
			transcript_api = type((cx.agents :: any).transcript) == "function",
			git_repo_api = type((cx :: any).git) == "table" and type(((cx :: any).git :: any).repo) == "function",
			panes_lookup_ok = false,
			panes_exited_numbers = 0,
			hosts = env.null,
			connected_hosts = env.null,
			plugin_version = observer.VERSION,
		}
		local ok, list = pcall(function()
			return cx.agents:list()
		end)
		if ok and type(list) == "table" then
			out.agents_list_ok = true
			local seen: { [string]: boolean } = {}
			for _, a in list :: { any } do
				if type(a) == "table" then
					out.agents += 1
					for field in out.non_null do
						local v = a[field]
						if v ~= nil and v ~= T.json.null then
							out.non_null[field] += 1
						end
					end
					local st = text.str(a.state)
					if st ~= nil and not seen[st] and #out.states < 16 then
						seen[st] = true
						table.insert(out.states, string.sub(st, 1, 32))
					end
				end
			end
			table.sort(out.states)
		end
		local pok, panes = pcall(function()
			return cx.session:panes()
		end)
		if pok and type(panes) == "table" then
			out.panes_lookup_ok = true
			s.caps.exit_status = true
			for _, p in panes :: { any } do
				if type(p) == "table" and type(p.exited) == "number" then
					out.panes_exited_numbers += 1
				end
			end
		end
		local hok, hosts = pcall(function()
			return cx.hosts:list()
		end)
		if hok and type(hosts) == "table" then
			local n, connected = 0, 0
			for _, h in hosts :: { any } do
				n += 1
				if type(h) == "table" and h.state == "connected" then
					connected += 1
				end
			end
			out.hosts = n
			out.connected_hosts = connected
		end
		T.fs.mkdir(T.plugin.data)
		local path = T.plugin.data .. "/probe.json"
		T.fs.write(path, T.json.encode(out, true))
		cx:toast("success", "Tern Dot: probe written", path)
	end

	local function command(id: string, title: string, run: (cx: WindowCx) -> ())
		T.command({
			id = id,
			title = title,
			run = function(cx: WindowCx)
				local ok, err = pcall(run, cx)
				if not ok then
					T.log.warn("tern-dot-observer command failed:", id, err)
				end
			end,
		})
	end

	command("status", "Tern Dot: status", status)
	command("pause", "Tern Dot: pause observing", function(cx: WindowCx)
		s.paused = true
		cx:toast("info", "Tern Dot: observing paused")
	end)
	command("resume", "Tern Dot: resume observing", function(cx: WindowCx)
		s.paused = false
		cx:toast("info", "Tern Dot: observing resumed")
	end)
	command("probe", "Tern Dot: capability probe", probe)

	s.caps.agent_finished = pcall(T.on, "agent_finished", function(ev: any, _cx: WindowCx?)
		pcall(on_finished, ev)
	end)

	-- Start at load, not window_start: a plugin reload doesn't fire window_start again.
	if s.disabled == nil then
		schedule(0)
	end

	return { state = s }
end

return observer
