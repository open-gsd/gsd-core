---
type: Changed
pr: 7342
---
**`find-phase` now names the same directory as every other phase command** — it answers from the shared phase resolver (ADR-7241) instead of its own archive walk. A number that several milestone archives hold returns `found: false` with their paths in `ambiguous_matches`, where before the oldest archive won; pass `--milestone <version>` to name one. A phase that only a workstream archive (`milestones/ws-*/phases/`) holds is now found. A reference carrying another project's code (`OTHER-01`) no longer falls back to the bare number. Ambiguous matches inside one archive are listed as project-relative paths, as the `init` phase verbs list them, instead of bare directory names. A phase archived under a suffixed version (`v1.0-rc1-phases`), which only `find-phase` could find, now resolves for the other phase commands too. (#7253)
