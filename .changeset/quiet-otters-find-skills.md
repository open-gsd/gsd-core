---
type: Fixed
pr: 7365
---
**OpenCode global skills are found when `OPENCODE_CONFIG` is set** — `agent_skills` `global:` entries came up empty under hosts that pass an extra config file. GSD used that file's folder as OpenCode's home. It now uses `OPENCODE_CONFIG_DIR`, then `XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`. The next install or update writes there, often to `~/.config/opencode`. It leaves any copy beside the file in place. To uninstall that copy, pass `--config-dir`. (#7019)
