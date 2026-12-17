---
type: Fixed
pr: 7250
---
**Cursor install and uninstall no longer replace or delete a symlinked hooks.json** — with hooks.json linked from a dotfiles directory, uninstall deleted the link (or replaced it with a regular file) and a reinstall with changes replaced it, while the linked file kept GSD's hook entries after the hook scripts were gone, with or without GSD_ALLOW_SYMLINKED_DEST; the Cursor writer now refuses a symlinked hooks.json without the opt-in (naming it, before anything is changed) and with the opt-in edits the file the link points at and keeps the link, the policy the Windsurf and Codex hooks.json writers already apply.
