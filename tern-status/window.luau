--!strict
-- Tern Dot status indicator. Shows whether the local bridge and the Cloudflare
-- tunnel are up and whether observation is current, and starts/stops them via
-- `services/supervisor.ts` (detached processes, lock-protected, so several
-- windows never start duplicates). Separate from tern-dot-observer, which
-- stays strictly read-only and never runs processes.

local POLL_MS = 10000
local HOME = tern.getenv("HOME") or ""
local NODE = { HOME .. "/.local/share/mise/shims/node", "/opt/homebrew/bin/node", "/usr/local/bin/node" }
local SUPERVISOR = tern.plugin.dir .. "/../services/supervisor.ts"

type Status = {
	known: boolean,
	bridge: string,
	tunnel: string,
	health: string?,
	reasons: { string },
	subscriptions: number,
	pending: number,
	error: string?,
}
local now: Status = { known = false, bridge = "unknown", tunnel = "unknown", reasons = {}, subscriptions = 0, pending = 0 }
local busy = false
local autostarted = false

local function node(): string?
	for _, c in NODE do
		if tern.fs.exists(c) then
			return c
		end
	end
	return nil
end

-- Autostart unless `{"autostart": false}` is in this plugin's data dir config.json.
local function autostart_enabled(): boolean
	local ok, raw = pcall(tern.fs.read, tern.plugin.data .. "/config.json", 4096)
	if not ok or type(raw) ~= "string" then
		return true
	end
	local dok, cfg = pcall(tern.json.decode, raw)
	return not (dok and type(cfg) == "table" and cfg.autostart == false)
end

local function toast(cx: WindowCx?, level: ToastLevel, text: string, sub: string?)
	if cx then
		cx:toast(level, text, sub)
	end
end

local function absorb(v: any)
	local s = if type(v) == "table" then v.status else nil
	if type(s) ~= "table" then
		return
	end
	local h = if type(s.health) == "table" then s.health else nil
	local reasons: { string } = {}
	if h and type(h.reasons) == "table" then
		for _, r in h.reasons do
			if type(r) == "string" then
				table.insert(reasons, r)
			end
		end
	end
	now = {
		known = true,
		bridge = if type(s.bridge) == "string" then s.bridge else "unknown",
		tunnel = if type(s.tunnel) == "string" then s.tunnel else "unknown",
		health = if h and type(h.status) == "string" then h.status else nil,
		reasons = reasons,
		subscriptions = if h and type(h.subscriptions) == "number" then h.subscriptions else 0,
		pending = if h and type(h.pending) == "number" then h.pending else 0,
		error = nil,
	}
end

-- Runs `supervisor.ts <verb>`; `done(ok, cx)` after the status is absorbed.
local function supervise(verb: string, done: ((boolean, WindowCx?) -> ())?)
	local bin = node()
	if not bin then
		now.error = "node not found"
		tern.chrome.refresh()
		if done then
			done(false, nil)
		end
		return
	end
	busy = true
	tern.process.run(
		{ bin, "--disable-warning=ExperimentalWarning", SUPERVISOR, verb },
		{ cwd = tern.plugin.dir, timeout_ms = 30000 },
		function(r, cx)
			busy = false
			local ok, v = pcall(tern.json.decode, r.stdout)
			local good = r.status == 0 and ok and type(v) == "table" and v.ok == true
			if good then
				absorb(v)
			else
				now.error = if ok and type(v) == "table" and type(v.error) == "string" then v.error else "supervisor failed"
			end
			tern.chrome.refresh()
			if done then
				done(good, cx)
			end
		end
	)
end

local function down_parts(): boolean
	return now.bridge == "stopped" or now.tunnel == "stopped"
end

local function poll(_cx: WindowCx?)
	if not busy then
		supervise("status", function(ok, _)
			if ok and not autostarted and down_parts() and autostart_enabled() then
				autostarted = true
				supervise("up")
			end
			autostarted = true
		end)
	end
	tern.timer(POLL_MS, poll)
end
tern.timer(0, poll)

local function summary(): (string, string)
	if not now.known then
		return "Tern Dot: unknown", now.error or "no status yet"
	end
	local head = string.format("Tern Dot: bridge %s, tunnel %s", now.bridge, now.tunnel)
	local sub = if now.health
		then string.format(
			"health %s%s · %d subscription(s) · %d queued",
			now.health,
			if #now.reasons > 0 then " (" .. table.concat(now.reasons, ", ") .. ")" else "",
			now.subscriptions,
			now.pending
		)
		else "bridge not answering"
	return head, sub
end

tern.command({
	id = "start",
	title = "Tern Dot: start bridge + tunnel",
	icon = "bulb",
	run = function(cx)
		toast(cx, "info", "Tern Dot: starting…")
		supervise("up", function(ok, cx2)
			local head, sub = summary()
			toast(cx2, if ok then "success" else "error", head, if ok then sub else now.error)
		end)
	end,
})
tern.command({
	id = "stop",
	title = "Tern Dot: stop bridge + tunnel",
	icon = "bulb",
	run = function(cx)
		supervise("down", function(ok, cx2)
			toast(cx2, if ok then "info" else "error", if ok then "Tern Dot: stopped" else "Tern Dot: stop failed", now.error)
			supervise("status")
		end)
		toast(cx, "info", "Tern Dot: stopping…")
	end,
})
tern.command({
	id = "status",
	title = "Tern Dot: service status",
	icon = "bulb",
	run = function(cx)
		local head, sub = summary()
		toast(cx, "info", head, sub)
	end,
})

tern.chrome.status(function(_pane: StatusPaneInfo): { StatusSegment }?
	if not now.known then
		return nil
	end
	if now.bridge == "stopped" and now.tunnel == "stopped" then
		return { { text = "Dot off", icon = "bulb", tone = "muted", command = "plugin.tern-dot-status.start" } }
	end
	if down_parts() or now.tunnel == "connecting" then
		local missing = if now.bridge == "stopped" then "bridge" elseif now.tunnel == "stopped" then "tunnel" else "tunnel…"
		return { { text = "Dot · " .. missing, icon = "bulb", tone = "error", command = "plugin.tern-dot-status.start" } }
	end
	if now.health == "ok" then
		local text = if now.subscriptions > 0 then string.format("Dot · %d", now.subscriptions) else "Dot"
		return { { text = text, icon = "bulb", command = "plugin.tern-dot-status.status" } }
	end
	return { { text = "Dot · " .. (now.health or "?"), icon = "bulb", tone = "muted", command = "plugin.tern-dot-status.status" } }
end)
