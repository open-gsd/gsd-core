---
type: Fixed
pr: 7284
---
**Capability guidance addressed to the executor now reaches it** — a contribution declared `into: executor` at `execute:wave:pre` installed and rendered but never entered any executor prompt, and the bundled `external-job` long-compute guidance now arrives before the wave runs. Its submit command is now `gsd_run external-job submit` with `--expected` and `--verify`, so it runs in an installed project (#7282).
