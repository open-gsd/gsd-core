---
type: Fixed
pr: 7145
---
**`/gsd-mvp-phase` now refuses an active or completed phase without `--force`** — the status guard looked the phase up under a field `roadmap.analyze` does not publish, so it read every phase as not started and never refused. It now matches the row by `number`.
