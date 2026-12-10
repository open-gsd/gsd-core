---
type: Fixed
pr: 7123
---
**The orphan-worktree reaper no longer removes a directory that replaced the one it inspected on Windows** — the swap check compared file ids as JavaScript numbers, which cannot hold a 64-bit NTFS id, so a recreated directory could pass for the original; it now compares the full-width ids. (#7122)
