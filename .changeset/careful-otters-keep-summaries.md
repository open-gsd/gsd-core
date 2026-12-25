---
type: Fixed
pr: 0
---
**`phase remove` no longer loses or orphans finished work** — a phase whose only summary was `plans/02-01-SUMMARY.md`, `plans/SUMMARY.md` or `plans/02-SUMMARY.md` was deleted without `--force`, and an unlistable phases folder or a linked phase folder lost its ROADMAP entry while the folder stayed. `phase remove` now refuses and changes nothing when the phase holds a summary or `plans` is a file or a dead link (`--force` still removes), and, even with `--force`, when `.planning/phases`, the phase folder or any folder below it cannot be listed, the phase folder is a link, a later phase it would renumber is a link, or something it would have to change or read denies access (a read-only folder used to leave the removal half done). The phase folder is now renamed aside first and deleted last: a delete that fails still removes the phase and names the leftover in `directory_left_behind`. (#7521)
