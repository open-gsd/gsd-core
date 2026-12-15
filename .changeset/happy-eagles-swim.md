---
type: Fixed
pr: 7095
---
**`/gsd-code-review --ws <name>` now reviews with that workstream's reviewer settings** — the reviewer point, the reviewer lane dispatch (hooks and lane effort) and the reviewer hook rules were read from the active workstream instead of the one named by `--ws`, so the review ran with another workstream's configuration.
