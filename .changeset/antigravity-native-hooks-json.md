---
type: Fixed
pr: 0
---
**GSD hooks now run on Antigravity** — the installer registered them under `settings.json` `hooks`, which Antigravity never loads. They now go to `~/.gemini/config/hooks.json`, or `.agents/hooks.json` for a local install, through a protocol adapter. Reinstalling removes the old GSD entries and keeps yours.
