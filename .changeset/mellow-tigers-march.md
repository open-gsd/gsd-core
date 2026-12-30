---
type: Fixed
pr: 7989
---
**`state add-roadmap-evolution` writes its entry when the `Accumulated Context` heading has an unusual form** — if that heading was the last line of `STATE.md` without a line break, or had two spaces in its name and no `Roadmap Evolution` section below it, the command refused with `out_of_scope` and wrote nothing. (#7896)
