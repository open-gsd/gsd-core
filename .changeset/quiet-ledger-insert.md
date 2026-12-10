---
type: Fixed
pr: 7125
---
**Adding or inserting a phase now updates the ROADMAP Progress table and execution-order line, keeps a parenthetical phase name, and reports why a state key failed** — `phase insert`, `add` and `add-batch` left the Progress table and the `1 → 2 → 3` order line stale when a checklist existed, `01.1 (Hotfix pass) — not planned yet` took the dash tail as the name, `state.patch` listed a frontmatter key such as `stopped_at` in `failed` with no reason, and `/gsd:insert-phase` never read the files back. (#6506)
