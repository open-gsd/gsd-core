---
type: Fixed
pr: 7346
---
**A Codex install that registers no agent roles no longer replaces a dangling `config.toml` symlink** — with a profile that stages no agents, a `config.toml` linked to a missing file was overwritten with a plain file holding `[features] hooks = true`, and the install exited 0, with or without `GSD_ALLOW_SYMLINKED_DEST`. It now refuses with the same message and exit code as an install that registers agent roles, and leaves the link as it was. Both installs now say that the link points to a path that does not exist, or that it cannot be resolved (for example a link loop), instead of advising `GSD_ALLOW_SYMLINKED_DEST=1`, which does not help there.
