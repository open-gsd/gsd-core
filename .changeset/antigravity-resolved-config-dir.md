---
type: Fixed
pr: 0
---
**A global Antigravity install now points its skills and agents at the config dir it actually installed into, and allows reading them** — with `ANTIGRAVITY_CONFIG_DIR` set or the probe picking `antigravity-cli`/`antigravity-ide`, converted skills and agents, and non-include paths in gsd-core workflow and reference files, still referenced `~/.gemini/antigravity/`, so the workflow includes in skills and agents pointed at a directory the install never wrote, and the `read_file` allow-rules for global skills and agents named `<config dir>/{agents,skills}` while they are written under `~/.gemini/config`, so reads kept prompting; re-installing corrects existing files, and re-installing or uninstalling also removes the old rule strings. (#6906)
