---
type: Fixed
pr: 7067
---
**Kimi CLI and Kimi Code uninstall refuse before removing anything when `config.toml` cannot be finished** — a symlinked `config.toml` without `GSD_ALLOW_SYMLINKED_DEST`, or one whose directory cannot take the temp file, used to throw after the skills, agents and hooks were already deleted, leaving a half-removed install; it now prints the reason and "Nothing was uninstalled." and exits 1. (#6522)
