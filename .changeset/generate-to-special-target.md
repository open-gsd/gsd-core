---
type: Fixed
pr: 0
---
**`generate-claude-md` and `generate-claude-profile` now write to a FIFO or `/dev/stdout`** — they hung or failed with `EACCES` because they read the target first; a config-derived or `--global` FIFO is now refused instead of hanging. (#7129)
