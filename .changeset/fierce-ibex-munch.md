---
type: Fixed
pr: 7839
---
**Codex uninstall keeps your own settings in `config.toml`** — it no longer removes `multi_agent` and `default_mode_request_user_input`, which older GSD versions set without recording it, and prints a line that names the ones it leaves. A `config.toml` that holds nothing of GSD's is no longer rewritten or deleted. (#7533)
