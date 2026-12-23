---
type: Fixed
pr: 0
---
**A global Antigravity install now allows reading its skills and agents** — the `read_file` rules named the config dir, but both are written under `~/.gemini/config`. Re-installing or uninstalling removes the old rules. With a non-default config dir, some remaining skill and reference paths still named `~/.gemini/antigravity/`, and commands that read an agent definition now find it. Re-installing corrects them. (#6906)
