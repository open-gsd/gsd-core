---
type: Fixed
pr: 7508
---
**An install no longer drops your own hook when it shares a group with a GSD hook** — the cleanup of retired GSD hooks removed the whole group, and the move of GSD hooks from `settings.json` to `settings.local.json` took your command with it or lost it; now only the GSD commands are removed or moved, a matcher repair leaves your matcher alone, and the shared file loses only retired `gsd-*` hooks. An older or hand-written call of an installed guard script is rewritten to the command this install writes. (#7329)
