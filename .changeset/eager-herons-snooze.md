---
type: Changed
pr: 0
---
**The reported milestone percentage now counts every phase equally** — an open phase earns credit for each finished plan, so the percentage for a milestone with an open phase differs from earlier versions, and every state write uses the same rule. A phase counts as completed when the disk or the ROADMAP says so, each phase once, and a ROADMAP row of a phase that the milestone neither declares nor has a folder for no longer counts; `state sync` recounts them, so it can lower the number. It reads 100 when the count of completed phases reaches the total. Naming a progress field no longer lowers a completed counter. (#7455)
