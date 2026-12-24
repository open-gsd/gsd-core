---
type: Fixed
pr: 7415
---
**`/gsd-ingest-docs` now gives the roadmapper a defined `new-project-from-ingest` mode** — the workflow sent that mode to `gsd-roadmapper`, which knew only the `/gsd-new-project` flow, so it had no instructions for writing PROJECT.md and REQUIREMENTS.md from the ingested documents, keeping ADR-locked decisions, reading the competing variants, or planning only the remaining work in an existing codebase. The planner, plan checker, phase researcher and doc writer now also define every mode the workflows send them, and a parity test fails when a workflow passes a mode its agent does not define. `init ingest-docs` now returns a `codebase_dir` field, and `init onboard` resolves `codebase_dir` and `codebase_dir_exists` under the active workstream's planning directory, where the codebase map is written, instead of the project root. (#6696)
