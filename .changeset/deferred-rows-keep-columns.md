---
type: Fixed
pr: 0
---
**A `|` in an acknowledged item no longer breaks its row under `## Deferred Items`** — the row gained an extra cell and its columns shifted. Milestone close now prints the finished rows with `|` and `\` escaped and control characters other than TAB turned into spaces (a lone CR no longer splits a cell in any table GSD writes). Every accepted acknowledge call gets its own row, also when another is refused and the close stops; two open items with the same identifiers now stop it too, so that one can be renamed. (#7420)
