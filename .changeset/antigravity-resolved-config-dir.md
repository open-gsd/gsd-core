---
type: Fixed
pr: 7389
---
**A global Antigravity install now points at the folders it writes** — re-installing corrects agent references on every global install, and skill and reference paths that named `~/.gemini/antigravity/` under a non-default config dir. The `read_file` rules for its skills and agents now name `~/.gemini/config`, and re-installing or uninstalling removes the old ones. Its hooks now follow `--config-dir` and `ANTIGRAVITY_CONFIG_DIR`, including a folder outside your home folder on the same drive. Messages such as `gsd: warning` keep their colon in Copilot, Cursor and Windsurf installs. A "no sessions found" error now names the Claude Code history folder that was searched. (#6906)
