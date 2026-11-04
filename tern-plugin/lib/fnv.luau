--!strict
-- FNV-1a 32-bit, as 8 lowercase hex digits. Opaque change detection only; not a security hash.

local fnv = {}

local OFFSET = 2166136261
local TWO32 = 4294967296

-- 16777619 = 2^24 + 403; split so every intermediate stays exact in a double.
local function step(h: number, byte: number): number
	h = bit32.bxor(h, byte)
	return (bit32.lshift(h, 24) + h * 403) % TWO32
end

function fnv.number(s: string): number
	local h = OFFSET
	for i = 1, #s do
		h = step(h, string.byte(s, i))
	end
	return h
end

function fnv.hex(s: string): string
	return string.format("%08x", fnv.number(s))
end

return fnv
