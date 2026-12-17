---
type: Fixed
pr: 7247
---
**OpenCode uninstall no longer deletes a symlinked `settings.json`** — when `settings.json` was a link (for example into a dotfiles repo) to a file holding `{}`, uninstall removed the link and printed "Removed empty settings.json", with or without `GSD_ALLOW_SYMLINKED_DEST`, leaving the dotfiles copy orphaned; the empty-settings cleanup now leaves a symlinked `settings.json` and its target as they are, and still removes a regular empty one.
