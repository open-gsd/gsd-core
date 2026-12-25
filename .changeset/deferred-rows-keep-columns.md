---
type: Fixed
pr: 0
---
**A `|` in an acknowledged item no longer breaks its row under `## Deferred Items`** — the row gained an extra cell and its columns shifted. Milestone close now prints the finished rows with `|` and `\` escaped. Items acknowledged before or after a refused one now get their rows too, though the close still stops. (#7420)
