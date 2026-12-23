---
type: Fixed
pr: 0
---
**Per-repository release mapping honors `--ws`** — `/gsd-complete-milestone --ws <name>` stopped with `no_sub_repos`, or checked and tagged the root config's repositories, because the release map step dropped the workstream from its tag and archive dry-run calls. (#7112)
