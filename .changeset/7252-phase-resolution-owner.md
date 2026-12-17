---
type: Changed
pr: 7263
---
**A phase number that matches more than one directory is now refused everywhere, instead of resolving to a guess** — Phase lookups go through one resolver (ADR-7241). When a number matches two directories in `.planning/phases/`, `phase list-plans`, `phase complete`, `scaffold` and the other phase commands report the phase as not found instead of acting on the project root. The `init` phase verbs report `phase_found: false` and list the directories in `ambiguous_matches` (before, every verb except `phase-op` reported `phase_found: true`). A number held by several milestone archives is refused with the archive paths, where before the newest archive won. A reference carrying another project's code (`OTHER-01`) no longer falls back to the bare number for any command (#7252).
