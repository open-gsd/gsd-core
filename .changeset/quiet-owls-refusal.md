---
type: Changed
pr: 6950
---
**`state planned-phase --plans` exits non-zero and writes nothing when it cannot record the count** — it used to exit 0 and report success on a STATE.md with no readable plan position or total; the refused cases and the `plans_no_line`, `plans_below_position` and `ambiguous_plan_position` reasons are in `docs/COMMANDS.md`, and `plan-phase` step 13b now tells the orchestrator to act on the message. (#6950)
