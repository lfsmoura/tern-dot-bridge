--!strict
-- Pure string helpers: labels, paths, previews and URL checks. No `tern` access.

local text = {}

local PROGRAMS: { [string]: boolean } = {
	omp = true,
	claude = true,
	codex = true,
	gemini = true,
	aider = true,
	opencode = true,
}

-- A Lua string, or nil for nil / tern.json.null / anything else.
function text.str(v: any): string?
	if type(v) == "string" then
		return v
	end
	return nil
end

function text.trim(s: string): string
	return (string.gsub(string.gsub(s, "^%s+", ""), "%s+$", ""))
end

-- Allowlisted program label. Shells running omp report a null command (Tern docs), so nil means omp.
function text.program_label(command: string?): string
	if command == nil then
		return "omp"
	end
	local token = string.match(command, "^%s*(%S+)")
	if token == nil then
		return "unknown"
	end
	local base = string.lower(string.match(token, "([^/]+)$") or token)
	if PROGRAMS[base] then
		return base
	end
	return "other"
end

-- Longest prefix of `s` of at most `max` bytes that does not end inside a UTF-8 sequence.
function text.utf8_cut(s: string, max: number): string
	if #s <= max then
		return s
	end
	local n = max
	while n > 0 do
		local nb = string.byte(s, n + 1)
		if nb == nil or bit32.band(nb, 0xC0) ~= 0x80 then
			break
		end
		n -= 1
	end
	return string.sub(s, 1, n)
end

-- Untrusted preview text: control characters other than "\n" become spaces, invalid UTF-8 bytes
-- become "?", and the result is cut to `max` bytes on a character boundary.
function text.preview(s: string, max: number): string
	local cleaned = string.gsub(s, "[\0-\9\11-\31\127]", " ")
	if utf8.len(cleaned) == nil then
		cleaned = string.gsub(cleaned, "[\128-\255]", "?")
	end
	return text.utf8_cut(cleaned, max)
end

-- Whether `path` is `root` or below it, on a path-segment boundary. Paths with ".." segments never match.
function text.under_root(path: string, root: string): boolean
	if root == "" or string.sub(root, 1, 1) ~= "/" or string.sub(path, 1, 1) ~= "/" then
		return false
	end
	if string.find(path .. "/", "/%.%./") or string.find(root .. "/", "/%.%./") then
		return false
	end
	while #root > 1 and string.sub(root, -1) == "/" do
		root = string.sub(root, 1, -2)
	end
	if root == "/" or path == root then
		return true
	end
	return string.sub(path, 1, #root + 1) == root .. "/"
end

function text.under_any(path: string?, roots: { string }): boolean
	if path == nil then
		return false
	end
	for _, root in roots do
		if text.under_root(path, root) then
			return true
		end
	end
	return false
end

-- Final path segment, or nil for empty, "." or "..".
function text.basename(path: string): string?
	local name = string.match(path, "([^/]+)$")
	if name == nil or name == "" or name == "." or name == ".." then
		return nil
	end
	if #name > 80 then
		name = text.utf8_cut(name, 80)
	end
	return name
end

-- One control-stripped line, trimmed, or nil when nothing remains.
function text.one_line(s: string, max: number): string?
	local cleaned = text.trim(string.gsub(text.preview(s, max), "%s+", " "))
	if cleaned == "" then
		return nil
	end
	return cleaned
end

-- Whether this cwd may contribute question text, turn excerpts and git identity.
-- "all" allows every cwd except deny roots (an explicit preview root still wins).
-- "opt_in" allows preview roots only. "off" allows none. Missing policy is opt_in.
function text.detail_allowed(cwd: string?, reports: string, preview_roots: { string }, deny_roots: { string }): boolean
	if cwd == nil or reports == "off" then
		return false
	end
	if reports ~= "all" then
		return text.under_any(cwd, preview_roots)
	end
	if text.under_any(cwd, preview_roots) then
		return true
	end
	if text.under_any(cwd, deny_roots) then
		return false
	end
	return true
end

-- The normalized bridge URL when it is plain HTTP on a loopback literal (127.0.0.1 or [::1]), else nil.
function text.loopback_url(url: string): string?
	local u = string.gsub(url, "/+$", "")
	local port = string.match(u, "^http://127%.0%.0%.1:(%d+)$") or string.match(u, "^http://%[::1%]:(%d+)$")
	if port ~= nil then
		local p = tonumber(port)
		if p == nil or p < 1 or p > 65535 then
			return nil
		end
		return u
	end
	if u == "http://127.0.0.1" or u == "http://[::1]" then
		return u
	end
	return nil
end

-- A bearer token safe to put in a header (RFC 6750 b64token characters only).
function text.valid_token(token: string): boolean
	return #token >= 8 and #token <= 512 and string.match(token, "^[%w%-%._~%+/]+=*$") ~= nil
end

return text
