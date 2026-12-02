---
type: Fixed
pr: 5424
---
**`state planned-phase --plans` exits non-zero and writes nothing when it cannot record the count** — it used to exit 0 and report success. It now refuses a STATE.md with no plan line, a plan line only in the frontmatter, a `Plan:` value with no total (`2 of 5.5`, `2 of 5a`, `2 of5`, `2 of: 5`), a count below the recorded position or a position above 9007199254740991, `Plan:` and `Current Plan:` lines that differ, and an invalid `--plans` value (`3.5`, `3abc`, `-1`). Its `--json-errors` reason is `plans_no_line`, `plans_below_position` or `ambiguous_plan_position`. (#5320)
