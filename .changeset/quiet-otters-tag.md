---
type: Fixed
pr: 7403
---
**Per-repository release mapping honors `--ws`** — `/gsd-complete-milestone --ws <name>` stopped with `no_sub_repos` or `repo_not_configured`, and checked the archive against the root milestone, because the release map step dropped the workstream from its tag and archive dry-run calls. (#7112)
