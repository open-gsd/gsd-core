---
type: Changed
pr: 7479
---
**discuss-phase now checks the decision format before it commits CONTEXT.md** — decisions without a readable `D-NN` id were skipped by the plan gate and never checked. The workflow now rewrites them in the right form, at most twice, and otherwise stops before the commit, lists the lines and sets the file aside as `CONTEXT-DRAFT.md`, which a later discuss-phase run can continue from. `workflow.context_coverage_gate: false` turns the check off. (#4882)
