---
type: Changed
pr: 5454
---
**`gsd-tools query commit` now resolves the phase from `--files` and `--files-removed` paths together** — a removal under a phase directory honors that phase's `phase_commit_docs` override, also when `--files` names no phase. It prints `skipped` and commits nothing when the override is false (#5506).
