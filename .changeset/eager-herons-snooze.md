---
type: Changed
pr: 7477
---
**The reported milestone percentage now counts every phase equally, from what the disk and the ROADMAP show** — a finished phase counts 1, also after it got more work while its report still says `passed`, and an open phase earns credit for each finished plan, so the percentage differs from earlier versions. The stored completed count decides only with no phase folder and no ROADMAP mark; a file written by an older version may hold a higher count than the percent suggests until `state sync` corrects it. (#7455)
