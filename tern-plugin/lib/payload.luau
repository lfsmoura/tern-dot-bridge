--!strict
-- Pure payload construction (no `tern` access): what the observer sends, and only that.
-- `env.null` / `env.array` are tern.json.null / tern.json.array in the plugin and plain stand-ins in tests.

local fnv = require("./fnv")
local text = require("./text")
local turn = require("./turn")

local payload = {}

payload.MAX_AGENTS = 256
payload.PREVIEW_BYTES = 2048
payload.HASH_BYTES = 4096

export type Env = {
	null: any,
	array: (t: { any }?) -> { any },
}

export type AgentCtx = {
	-- Pane id -> program exit status, from cx.session:panes(); nil when that lookup failed.
	exited: { [number]: number }?,
	preview_roots: { string },
	deny_roots: { string },
	-- "all" | "opt_in" | "off". Missing policy is treated as opt_in by the observer.
	reports: string,
	exclude: { [string]: boolean },
	-- cwd -> repo basename and branch. The git root itself is never included.
	git: { [string]: { repo_name: string?, branch: string? } },
}

export type Row = { [string]: any }

local function or_null(v: any, env: Env): any
	if v == nil then
		return env.null
	end
	return v
end

local function exit_status(v: any): number?
	if type(v) == "number" and v == math.floor(v) and v >= -1 and v <= 65535 then
		return v
	end
	return nil
end

-- One observed agent from a cx.agents:list() entry, or nil when it is unusable or excluded by policy.
-- Raw command lines, titles and environment never appear in the row: only label and hash.
function payload.agent(raw: any, ctx: AgentCtx, env: Env): Row?
	if type(raw) ~= "table" then
		return nil
	end
	local pane = raw.pane
	if type(pane) ~= "number" or pane < 0 or pane ~= math.floor(pane) then
		return nil
	end
	local state = text.str(raw.state)
	if state == nil or state == "" then
		state = "unknown"
	end
	state = string.sub(state :: string, 1, 32)

	local command = text.str(raw.command)
	local program = text.program_label(command)
	if ctx.exclude[program] then
		return nil
	end

	local model = text.str(raw.model)
	if model ~= nil then
		model = text.utf8_cut(model, 64)
	end
	local cwd = text.str(raw.cwd)
	if cwd ~= nil and (cwd == "" or #cwd > 1024) then
		cwd = nil
	end
	local delivery_error = text.str(raw.delivery_error)

	local status: number? = nil
	if state == "exited" and ctx.exited ~= nil then
		status = exit_status((ctx.exited :: { [number]: number })[pane])
	end

	local message_hash: string? = nil
	local message: string? = nil
	if state == "waiting_input" then
		local last = text.str(raw.last_message)
		if last ~= nil then
			message_hash = fnv.hex(string.sub(last, 1, payload.HASH_BYTES))
			if text.detail_allowed(cwd, ctx.reports, ctx.preview_roots, ctx.deny_roots) then
				message = text.preview(last, payload.PREVIEW_BYTES)
			end
		end
	end

	local git = if cwd ~= nil then ctx.git[cwd] else nil
	local repo_name: string? = if git ~= nil then git.repo_name else nil
	local branch: string? = if git ~= nil then git.branch else nil

	return {
		pane = pane,
		state = state,
		program = program,
		command_hash = fnv.hex(command or "shell"),
		model = or_null(model, env),
		cwd = or_null(cwd, env),
		delivery_error = delivery_error ~= nil and delivery_error ~= "",
		last_message_hash = or_null(message_hash, env),
		last_message = or_null(message, env),
		exit_status = or_null(status, env),
		repo_name = or_null(repo_name, env),
		git_branch = or_null(branch, env),
	}
end

function payload.agents(list: any, ctx: AgentCtx, env: Env): { Row }
	local rows = env.array()
	if type(list) ~= "table" then
		return rows
	end
	for _, raw in list do
		if #rows >= payload.MAX_AGENTS then
			break
		end
		local row = payload.agent(raw, ctx, env)
		if row ~= nil then
			table.insert(rows, row)
		end
	end
	return rows
end

-- Opaque scope key over the connected hosts' kind and name; "local" when none is known.
function payload.scope_key(hosts: any): string
	local keys: { string } = {}
	if type(hosts) == "table" then
		for _, h in hosts do
			if type(h) == "table" and h.state == "connected" then
				local kind = text.str(h.kind) or "?"
				local name = text.str(h.name) or "?"
				table.insert(keys, kind .. ":" .. name)
			end
		end
	end
	table.sort(keys)
	local source = if #keys == 0 then "local" else table.concat(keys, "\n")
	return "scope_" .. fnv.hex(source)
end

export type Signal = { id: number, pane: number, result: string, mono_ms: number, turn: turn.Excerpt? }
export type Gap = { dropped_signals: number, failed_posts: number, since_mono_ms: number? }
export type Timing = { poll_ms: number, max_poll_ms: number }

export type BodyFields = {
	instance: string,
	plugin_version: string,
	os: string,
	scope_key: string,
	seq: number,
	kind: string,
	wall_ms: number,
	mono_ms: number,
	capabilities: { agents_list: boolean, agent_finished: boolean, transcript: boolean, exit_status: boolean, git_repo: boolean },
	agents: { Row },
	signals: { Signal },
	gap: Gap?,
	timing: Timing?,
}

-- The ObservationBody table (bridge/src/ingest/schema.ts), ready for tern.json.encode.
function payload.body(f: BodyFields, env: Env): Row
	local signals = env.array()
	for _, s in f.signals do
		local row: Row = { id = s.id, pane = s.pane, result = s.result, mono_ms = s.mono_ms }
		if s.turn ~= nil then
			local excerpt = s.turn :: turn.Excerpt
			row.turn = {
				prompt = or_null(excerpt.prompt, env),
				assistant = or_null(excerpt.assistant, env),
				files = env.array(excerpt.files),
				commands = env.array(excerpt.commands),
				source = excerpt.source,
			}
		end
		table.insert(signals, row)
	end
	local agents = env.array()
	for _, a in f.agents do
		table.insert(agents, a)
	end
	local gap: any = env.null
	if f.gap ~= nil then
		local g = f.gap :: Gap
		gap = {
			dropped_signals = g.dropped_signals,
			failed_posts = g.failed_posts,
			since_mono_ms = or_null(g.since_mono_ms, env),
		}
	end
	local timing: any = env.null
	if f.timing ~= nil then
		local t = f.timing :: Timing
		timing = { poll_ms = t.poll_ms, max_poll_ms = t.max_poll_ms }
	end
	return {
		schema_version = 2,
		adapter = "tern-window-agents@1",
		observer = { instance = f.instance, plugin_version = f.plugin_version, os = string.sub(f.os, 1, 16) },
		scope = { key = f.scope_key },
		seq = f.seq,
		kind = f.kind,
		wall_ms = f.wall_ms,
		mono_ms = f.mono_ms,
		capabilities = {
			agents_list = f.capabilities.agents_list,
			agent_finished = f.capabilities.agent_finished,
			transcript = f.capabilities.transcript,
			exit_status = f.capabilities.exit_status,
			git_repo = f.capabilities.git_repo,
		},
		agents = agents,
		signals = signals,
		gap = gap,
		timing = timing,
	}
end

return payload
