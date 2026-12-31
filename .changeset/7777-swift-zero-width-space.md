---
type: Fixed
pr: 8128
---
**Swift test results that start with a zero-width space are now read** — `xcodebuild test` can print one before a result line. The TDD gate skipped those lines and refused a genuine RED as an incomplete report. (#7777)
