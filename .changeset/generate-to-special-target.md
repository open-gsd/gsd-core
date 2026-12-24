---
type: Fixed
pr: 7353
---
**`generate-claude-md` and `generate-claude-profile` now write to a FIFO or `/dev/stdout`** — they hung or failed with `EACCES` because they read the target first. A configured, default or `--global` target that is a FIFO or a device such as `/dev/null` is now refused with `ENXIO`. (#7129)
