---
type: Fixed
pr: 7986
---
**Four commands now run on a runtime that has no `gsd-tools` on `PATH`. They are `/gsd-quick`, `/gsd-review-backlog`, `/gsd-workstreams` and `/gsd-config`** — their text called `gsd-tools` by name, so such a runtime did not find the command. They now call `gsd_run`, which each install supplies. (#7875)
