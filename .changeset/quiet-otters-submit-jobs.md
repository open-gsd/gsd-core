---
type: Fixed
pr: 0
---
**The submit step of the external-job capability now works in an install** — the SLURM adapter was in no install, although the step that submits a long job calls it, so the step worked only in a gsd-core checkout. Each install now has `gsd-core/bin/slurm-adapter.cjs` beside the tools. `scripts/slurm-adapter.cjs` in a checkout keeps the same command line. (#7875)
