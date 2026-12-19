---
type: Changed
pr: 6928
---

**Inode 0 alone no longer lets the test-home sandbox guard allow a write** — On a filesystem that reports inode 0, such as FAT32, exFAT or an SMB share, the same-directory check behind `--phase-dir` and the test-home sandbox guard answered yes for any two readable directories on the same device, and it now compares native realpaths. (#4030)
