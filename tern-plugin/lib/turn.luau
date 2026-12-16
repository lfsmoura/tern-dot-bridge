--!strict
-- Bounded turn excerpt from an omp transcript tail. No tern access.
-- Absolute paths and home directories are reduced to a repo-relative path or a basename
-- before anything is handed to the bridge. The bridge redacts again.

local text = require("./text")

local turn = {}

turn.PROMPT_BYTES = 2000
turn.ASSISTANT_BYTES = 2000
turn.FILE_BYTES = 180
turn.COMMAND_BYTES = 80
turn.MAX_FILES = 8
turn.MAX_COMMANDS = 8
turn.MAX_MESSAGES = 40

export type Excerpt = {
	prompt: string?,
	assistant: string?,
	files: { string },
	commands: { string },
	source: string,
}

local FILE_MARKERS = { "edit", "write", "patch", "delete", "create", "str_replace", "multiedit", "notebook", "apply" }
local COMMAND_MARKERS = { "bash", "shell", "exec", "command", "terminal", "powershell" }

local function has_marker(name: string, markers: { string }): boolean
	local n = string.lower(name)
	for _, marker in markers do
		if string.find(n, marker, 1, true) then
			return true
		end
	end
	return false
end

local function scrub_home(path: string): string
	local s = string.gsub(path, "/Users/[^/%s]+", "~")
	return (string.gsub(s, "/home/[^/%s]+", "~"))
end

local function excerpt_text(s: string, max: number): string?
	local cleaned = text.trim(text.preview(s, max))
	if cleaned == "" then
		return nil
	end
	return cleaned
end

-- A path safe to leave Tern: repo-relative when `root` is known, otherwise a basename.
function turn.display_path(path: string, root: string?): string?
	if path == "" or string.find(path, "\n", 1, true) or string.find(path, "\r", 1, true) then
		return nil
	end
	if string.find(path, "..", 1, true) then
		return text.basename(scrub_home(path))
	end
	-- Match the git root before home-scrubbing, so the relative path keeps its directories.
	if root ~= nil and root ~= "" then
		local prefix = if string.sub(root, -1) == "/" then root else root .. "/"
		if path == root then
			return text.basename(root)
		end
		if string.sub(path, 1, #prefix) == prefix then
			local rel = string.sub(path, #prefix + 1)
			if rel ~= "" and string.sub(rel, 1, 1) ~= "/" then
				return text.utf8_cut(rel, turn.FILE_BYTES)
			end
		end
	end
	path = scrub_home(path)
	if string.sub(path, 1, 1) == "/" or string.sub(path, 1, 1) == "~" then
		return text.basename(path)
	end
	return text.utf8_cut(path, turn.FILE_BYTES)
end

local function tool_string(tool: any, names: { string }): string?
	if type(tool) ~= "table" then
		return nil
	end
	for _, name in names do
		local v = text.str(tool[name])
		if v ~= nil and v ~= "" then
			return v
		end
	end
	local meta = tool.metadata
	if type(meta) == "table" then
		for _, name in names do
			local v = text.str(meta[name])
			if v ~= nil and v ~= "" then
				return v
			end
		end
	end
	return nil
end

function turn.empty(): Excerpt
	return { prompt = nil, assistant = nil, files = {}, commands = {}, source = "none" }
end

local function command_line(raw: string): string?
	local first = string.match(scrub_home(raw), "^[^\n\r]*") or ""
	return text.one_line(first, turn.COMMAND_BYTES)
end

-- `messages` is the chronological omp transcript tail (other agents return no messages).
-- `last_message` is Tern's last assistant text, used when the transcript has no assistant text.
-- `root` is a git root kept only to strip a prefix; it is not copied into the excerpt.
function turn.excerpt(messages: any, last_message: string?, root: string?): Excerpt
	local prompt: string? = nil
	local assistant: string? = nil
	local files: { string } = {}
	local commands: { string } = {}
	local seen_file: { [string]: boolean } = {}
	local seen_cmd: { [string]: boolean } = {}
	local saw = false
	local count = 0

	if type(messages) == "table" then
		for _, msg in messages do
			count += 1
			if count > turn.MAX_MESSAGES then
				break
			end
			if type(msg) == "table" then
				local role = text.str(msg.role)
				local body = text.str(msg.text)
				if role == "user" or role == "assistant" then
					saw = true
				end
				if role == "user" and body ~= nil then
					prompt = excerpt_text(body, turn.PROMPT_BYTES)
				elseif role == "assistant" and body ~= nil and body ~= "" then
					assistant = excerpt_text(body, turn.ASSISTANT_BYTES)
				end
				if type(msg.tools) == "table" then
					for _, tool in msg.tools do
						local name = tool_string(tool, { "name", "tool" }) or ""
						local target = tool_string(tool, { "target", "path", "file" })
						local raw_cmd = tool_string(tool, { "text", "command", "input" })
						if has_marker(name, COMMAND_MARKERS) and #commands < turn.MAX_COMMANDS then
							local line = command_line(raw_cmd or target or name)
							if line ~= nil and not seen_cmd[line] then
								seen_cmd[line] = true
								table.insert(commands, line)
							end
						elseif has_marker(name, FILE_MARKERS) and target ~= nil and #files < turn.MAX_FILES then
							local shown = turn.display_path(target, root)
							if shown ~= nil and not seen_file[shown] then
								seen_file[shown] = true
								table.insert(files, shown)
							end
						end
					end
				end
			end
		end
	end

	local source = "none"
	if saw then
		source = "transcript"
		if assistant == nil and last_message ~= nil then
			assistant = excerpt_text(last_message, turn.ASSISTANT_BYTES)
		end
	elseif last_message ~= nil and last_message ~= "" then
		assistant = excerpt_text(last_message, turn.ASSISTANT_BYTES)
		source = "last_message"
	end

	return { prompt = prompt, assistant = assistant, files = files, commands = commands, source = source }
end

return turn
