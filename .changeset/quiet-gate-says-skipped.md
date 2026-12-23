---
type: Fixed
pr: 7396
---
**A skipped post-merge test gate now says it was skipped** — with no test runner detected, or no iOS Simulator available, `/gsd-execute-phase` ran no tests yet printed `Post-merge test gate passed`; it now ends on a skip line naming the reason. (#7190)
