---
type: Fixed
pr: 0
---
**Agents that replace a file from an earlier run now read it first and report a refused Write** — the deep-verify checkpoints and other reports left by an earlier run could stay in place and be read as current, because the agent wrote over a file it had not read and the Write was refused. The researcher agents keep their own handling of a failed Write. (#7305)
