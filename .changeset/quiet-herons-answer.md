---
type: Fixed
pr: 7493
---
**A flat config key that GSD reads is no longer reported as unknown** — a `.planning/config.json` with a key such as `subagent_timeout`, `plan_checker` or `text_mode` at the top level got `unknown config key(s) … these will be ignored`, although the value was used; a key that GSD does not read is still named. `/gsd-pr-branch` now also honors a top-level `pr_strict: true`; before, it filtered in default mode and left the structural planning files on the PR branch (#7311).
