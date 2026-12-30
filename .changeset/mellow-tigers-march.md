---
type: Fixed
pr: 7989
---
**`state add-roadmap-evolution` writes its entry when the `Accumulated Context` heading has an unusual form** — before, the command refused with `out_of_scope` and wrote nothing. This occurred when that heading was the last line of `STATE.md` without a line break. It also occurred when the heading had two spaces in its name and no `Roadmap Evolution` section below it. (#7896)
