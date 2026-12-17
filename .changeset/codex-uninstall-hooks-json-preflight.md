---
type: Fixed
pr: 0
---
**A Codex uninstall that refuses its hooks.json now refuses before it removes anything** — when `hooks.json` was a symlink without `GSD_ALLOW_SYMLINKED_DEST`, a dangling link or unparseable JSON, the uninstall removed GSD's skills, agent files and `config.toml` entries first and then stopped with a stack trace, leaving a half-removed install; it now checks `hooks.json` up front, prints why it refused and "Nothing was uninstalled.", exits 1 and leaves every file in place. A refused `config.toml` (a symlink without the opt-in, or a link target it cannot write) is now reported the same way instead of with a stack trace.
