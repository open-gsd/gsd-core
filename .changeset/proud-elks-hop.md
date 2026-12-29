---
type: Fixed
pr: 7847
---
Install and uninstall no longer lose user content of hooks.json for Codex, Cursor and Windsurf: a file GSD cannot read in full is left unchanged with a message naming it, and Cursor/Windsurf uninstall keeps a file that still holds a user key.
