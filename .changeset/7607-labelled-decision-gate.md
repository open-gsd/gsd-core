---
type: Fixed
pr: 7684
---
**Decision format check now catches labelled decisions without bold bullets** — `check.decision-coverage-plan` and `inspectDecisionFormat` now report `could-not-parse` with `unreadableIds` for `Decision` / `Locked decision` declarations (with or without list markers or bold) and standalone `### Decision D-NN:` headings instead of silently dropping them. (#7607)
