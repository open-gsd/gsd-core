---
type: Fixed
pr: 7003
---
**`verify plan-structure` rejects a task whose child tag is opened and never closed** — `extractPlanTaskInfos` and `validatePlanTaskStructure` (`src/verify.cts`) now track per-tag depth across `TASK_CHILD_TAG_SET` after stripping fenced and inline code, reporting `Task '<name>' has unbalanced <tag> tag` when an opener is unclosed or a stray closer appears. (#6961)
