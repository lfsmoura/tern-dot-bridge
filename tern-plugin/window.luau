--!strict
-- Tern Dot Observer: read-only agent awareness for the local tern-dot bridge.
-- Lists agents, panes and hosts and posts a bounded observation to http://127.0.0.1 only.
-- It never runs commands, types into panes or interrupts agents. Turn excerpts are a bounded tail, not a transcript.
-- `install` takes the `tern` table (typed inside the module) so tests can pass a stub;
-- the cast avoids re-checking the whole API structurally across the module boundary.
require("./lib/observer").install(tern :: any)
