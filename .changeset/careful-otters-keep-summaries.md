---
type: Fixed
pr: 0
---
**`phase remove` no longer loses or orphans finished work** — a phase whose only summary was `plans/02-01-SUMMARY.md`, `plans/SUMMARY.md` or `plans/02-SUMMARY.md` was deleted without `--force`, and an unlistable phases folder or a linked phase folder lost its ROADMAP entry while the folder stayed. `phase remove` now refuses and changes nothing when the phase holds a summary or `plans` is a file or a dead link (`--force` still removes), and, even with `--force`, when `.planning/phases`, the phase folder or `plans/` cannot be listed or the phase folder is a link. (#7521)
