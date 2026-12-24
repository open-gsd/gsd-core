---
type: Fixed
pr: 0
---
**`state-snapshot` reads the decisions and blockers of the shipped STATE.md** — both were empty for entries written under the template headings. `state validate` now warns with `S010` (`valid: false`, exit 1 with `--strict`) when a decisions or blockers section has content that cannot be read. `add-decision` and `add-blocker` now write multi-line text as one entry. (#7457)
