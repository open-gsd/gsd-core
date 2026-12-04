---
type: Changed
pr: 6950
---
**`state planned-phase --plans` exits non-zero and writes nothing when it cannot record the count** — it used to exit 0 and report success. It now refuses a STATE.md with no plan line, a plan line only in the frontmatter, a same-phase `Plan:` value with no readable total (`2 of 5.5`, `2 of 5a`, `2 OF 5`) or one that starts with digits but reads no position (`3/5`), and, on a same-phase replan, a count below the recorded position, a position above 9007199254740991, and `Plan:` and `Current Plan:` lines that differ. Its `--json-errors` reason is `plans_no_line`, `plans_below_position` or `ambiguous_plan_position`. A STATE.md with a `Total Plans in Phase:` line behaves as before. (#6950)
