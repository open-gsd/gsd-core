---
type: Fixed
pr: 7085
---
**`/gsd-ingest-docs` now names each classifier's output file itself instead of asking the classifier to compute a hash** — the classifier was told to name its output with a SHA-256 prefix it has no tool to compute, so parallel classifiers invented differing names and same-basename documents in different folders could collide. The orchestrator computes `<slug>-<hash>.json` and passes it as `OUTPUT_FILE`; the classifier writes exactly there. (#6692)
