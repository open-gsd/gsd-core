---
type: Fixed
pr: 7090
---
**A doubled slash, `.` or `..` segment in a commit path no longer bypasses the per-phase `phase_commit_docs` override** — `commit --files .planning/phases//01-x/…` resolved no phase, so a phase set to `false` was committed anyway; the phase detector now reads the path the way git does. (#6912)
