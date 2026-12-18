---
type: Fixed
pr: 7242
---
**A Codex install no longer replaces a dangling `hooks.json` symlink with a regular file** — a `hooks.json` linked to a missing file was overwritten with a plain file, with or without `GSD_ALLOW_SYMLINKED_DEST`, so the link was lost and its target never created; the install now refuses it in both opt-in states, naming the link and its missing target. (#5940)
