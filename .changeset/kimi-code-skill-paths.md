---
type: Fixed
pr: 7375
---
**Kimi Code skills use the Kimi Code install** — the generated skills named `~/.claude/` paths. `gsd-surface` also loaded and re-staged Claude Code's files. The installed skills and `gsd-surface` now use the default or selected Kimi Code directory. Paths that Kimi Code reads use the `~/` form. A directory outside your home directory stays an absolute path. `gsd-autopause` now says that it is unavailable on Kimi Code. (#6979)
