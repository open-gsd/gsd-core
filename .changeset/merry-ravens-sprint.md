---
type: Added
pr: 0
---
**`/gsd-review` can review only some of a phase's plans: `--plans <id,...>`, `--gaps`, `--unexecuted`** — a gap-closure cycle used to send every plan of the phase to every reviewer, executed work included, so the prompt grew with the phase and reviewers spent their context re-reviewing finished plans. Only the selected plans now reach the prompt; an unknown or ambiguous plan id, or a filter that matches nothing, stops the run before any reviewer starts and lists the phase's plan ids. A scoped run keeps the previous findings under `## Prior Review Cycles` in REVIEWS.md, and `/gsd-plan-phase --reviews` treats them as superseded only for the plans the new cycle reviewed. Without a scope flag the review covers the phase's live plans as `phase-plan-index` lists them: nested `plans/PLAN-NN.md` plans are now included and superseded plans are no longer sent.
