---
type: Fixed
pr: 7437
---
**`/gsd-next` and `/gsd-health` no longer change `.planning/config.json`** — a status check could save a normalized copy of the file when it held a legacy key such as `depth`, or a `planning.sub_repos` list that differs from the clones on disk. (#7407)
