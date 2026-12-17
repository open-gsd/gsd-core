---
type: Fixed
pr: 0
---
**A Codex install that registers no agent roles no longer replaces a dangling `config.toml` symlink** — with a profile that stages no agents, a `config.toml` linked to a missing file was overwritten with a plain file holding `[features] hooks = true` and the install exited 0, with or without `GSD_ALLOW_SYMLINKED_DEST`; it now refuses with the same message and exit code as the install that registers agent roles, and leaves the link as it was; that agent-roles install now prints "is a symlink to a path that does not exist — refusing to write. Fix or remove the link, then re-run." for a dangling `config.toml` link, where it used to print "contains a symlink the install root does not trust … re-run with GSD_ALLOW_SYMLINKED_DEST=1".
