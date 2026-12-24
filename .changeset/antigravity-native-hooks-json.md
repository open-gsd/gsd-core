---
type: Fixed
pr: 7349
---
**GSD hooks now run on Antigravity** — the installer registered them under `settings.json` `hooks`, which Antigravity never loads. They now go to `~/.gemini/config/hooks.json`, or `.agents/hooks.json` for a local install, through a protocol adapter. On Windows they need `node` on `PATH`, plus Git Bash for the `.sh` hooks. Reinstalling removes the old GSD entries and keeps yours. Post-tool advisories are not shown: Antigravity documents no field for them.
