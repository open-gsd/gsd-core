---
type: Fixed
pr: 7500
---
**The TDD review no longer reports missing RED and GREEN commits when git could not be asked** — a `git log` that ran past its time budget (a large or unpacked repository), a missing git, or a project without a repository or a commit was scored as "this plan has no commits", which blocked the phase under TDD mode and offered to record a deviation. `check tdd.review-checkpoint` now reports `unreadable` (exit 69) and names the plan and the reason; `--force-mvp-gate` does not release it. The schema-drift and decision-coverage checks keep their verdicts and say when the phase's commits could not be determined. (#7317)
