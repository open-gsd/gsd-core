---
type: Fixed
pr: 0
---
**`/gsd-quick`, `/gsd-review-backlog`, `/gsd-workstreams` and `/gsd-config` now run on a runtime that has no `gsd-tools` on `PATH`** — their text called `gsd-tools` by name, so such a runtime did not find the command. They now call `gsd_run`, which each install supplies. (#7875)
