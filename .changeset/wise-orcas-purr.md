---
type: Fixed
pr: 7239
---
**A dotfiles-managed settings.json symlink is no longer silently replaced by install, update or uninstall** — every run replaced the symlink with a plain file, leaving the dotfiles copy out of sync and GSD's hooks in the replacement; the settings write now refuses a symlink without GSD_ALLOW_SYMLINKED_DEST (naming the opt-in) and writes through the link with it, the policy the hooks.json and config.toml writers already applied.
