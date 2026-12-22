---
type: Added
pr: 7204
---
**`find-phase --milestone <version>` looks a phase up in one milestone only** — written `1.0` or `v1.0`, it searches that milestone's archive `milestones/v<version>-phases/`, and the active `phases/` only when `<version>` is the current milestone; `ambiguous_matches` and `searched_directories` cover that scope only, and a value that is not a milestone version is a usage error. Without the flag the lookup is unchanged. `/gsd-audit-milestone` now asks for the audited milestone's phases this way, so after `--reset-phase-numbers` it reads that milestone's own phase instead of stopping for a manual check when another milestone's archive or active phase holds the same number, and an older archive's ambiguous number no longer stops a phase the audited milestone has no directory for. (#6978)
