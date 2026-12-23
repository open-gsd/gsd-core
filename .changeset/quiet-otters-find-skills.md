---
type: Fixed
pr: 0
---
**OpenCode global skills resolve again when `OPENCODE_CONFIG` is set** — `agent_skills` `global:` entries came up empty under hosts that pass an extra config file, because GSD used that file's folder as OpenCode's home. It now uses `OPENCODE_CONFIG_DIR`, then `XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`. To uninstall an install placed beside that file, pass `--config-dir`. (#7019)
