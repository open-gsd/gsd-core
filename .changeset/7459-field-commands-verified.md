---
type: Fixed
pr: 0
---
**A placeholder milestone heading no longer replaces the milestone's name, and the STATE.md field commands check what they wrote** — with a ROADMAP heading such as `v3.0.0 milestone (ACTIVE)`, every command that writes STATE.md replaced the stored `milestone_name` with the placeholder; the name now stays, and without a stored name `init progress` and `progress json` give `null`. `state update` and `state patch` exit 1 and leave STATE.md unchanged when the new value would not be read back, for example below a code fence that is never closed or on a `**Status**:` line; before, they reported success with an outdated frontmatter. A `Progress` value that differs from the measured percent is reported with that percent as the reason, no longer as "not found". An example line in a closed code fence is no longer read as a field. `state update-progress` counts a summary that was added just before it ran. (#7459, #4316)
