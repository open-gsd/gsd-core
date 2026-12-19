---
type: Fixed
pr: 7209
---
**OpenCode `global:` agent skills no longer resolve under the `OPENCODE_CONFIG` file's folder** — a host that points `OPENCODE_CONFIG` at an extra config file (such as OpenChamber) no longer moves the global skills directory away from `OPENCODE_CONFIG_DIR` / `XDG_CONFIG_HOME/opencode` / `~/.config/opencode`.
