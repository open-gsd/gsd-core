---
type: Changed
pr: 0
---
**The reported milestone percentage now counts every phase equally** — an open phase earns credit for each finished plan, so the percentage for a milestone with an open phase differs from earlier versions, and `state sync`, `state update-progress` and every other state write report the same number. It reads 100 only when every phase is complete. Naming a progress field no longer lowers a completed counter. (#7455)
