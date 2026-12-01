---
type: Changed
pr: 6928
---

**Inode 0 alone no longer lets the test-home sandbox guard allow a write** — The same-directory check behind `--phase-dir` (`sameDirectory` in `real-home-guard`, which the test-home sandbox guard also reads) now compares native realpaths on a filesystem that reports inode 0, such as FAT32, exFAT or an SMB share, where it used to answer yes for any two readable directories on the same device. Its passwd-less marker check and its sandbox containment check apply the same rule. (#4030)
