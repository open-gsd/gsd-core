---
type: Added
pr: 7310
---
**A capability can now run a step when a phase's code review is recorded, at the new `code-review:post` loop point** — a tracker capability had no hook that ran when the review was recorded, so findings in `<NN>-REVIEW-DISPOSITION.md` reached a tracker late or never; the point runs its `step` hooks once per ledger write, never blocks the phase, and needs `engines.gsd` `>=1.26.0`. (#5745)
