---
type: Fixed
pr: 7238
---
**Capability install, update and remove no longer replace a symlinked shared file with a regular file** — a `--shared-file` that was a symlink (for example a dotfiles-managed `.mcp.json`) was silently swapped for a plain copy, cutting the link and leaving the real file unchanged. The command now refuses with a message naming `GSD_ALLOW_SYMLINKED_DEST=1`; with that opt-in it writes through to the link's target and keeps the link. A dangling link is always refused. (#5315)
