---
type: Fixed
pr: 7124
---
**`/gsd-code-review --files` anchors the reviewer lanes at the phase start, not at the last review commit** — after a committed REVIEW.md and a later config-only commit, `--codex`/`--cursor` were handed a base whose range held none of the listed files and reported clean on an empty diff. (#6474)
