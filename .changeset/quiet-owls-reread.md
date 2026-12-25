---
type: Fixed
pr: 0
---
**A second run of an agent now replaces its own report** — the deep-verify checkpoints and other reports left by an earlier run could stay in place and be read as current, because the agent wrote over a file it had not read and the Write was refused. Agents now read an existing file first and report a refused Write. (#7305)
