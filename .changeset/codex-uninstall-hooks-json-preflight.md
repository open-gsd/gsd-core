---
type: Fixed
pr: 7331
---
**A Codex uninstall that cannot read, parse or write `hooks.json` now removes nothing** — when `hooks.json` was a symlink without `GSD_ALLOW_SYMLINKED_DEST`, dangling, unreadable, invalid JSON or in a directory GSD could not write to, the uninstall removed skills and other files and then failed. It now checks these cases first, says why, prints "Nothing was uninstalled." and exits 1. A `hooks.json` with no GSD hook is left as found. (#5953)
