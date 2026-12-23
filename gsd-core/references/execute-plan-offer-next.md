# Execute-Plan Offer Next

The route table `execute-plan.md`'s `offer_next` step applies after a plan completes (#6724). Run it
after the `PHASE_COUNTS` / `PLAN_COUNT` / `SUMMARY_COUNT` block there, in the same shell that set
`GSD_WS` and `MILESTONE_VERSION` (`init_context` binds both).

| Condition | Route | Action |
|-----------|-------|--------|
| summaries < plans | **A: More plans** | Find next PLAN without SUMMARY — skip any plan whose `plan_id` matches a non-terminal async-job manifest (`external_job_waiting`; see `identify_plan`). Yolo: auto-continue. Interactive: show next plan, suggest `/gsd:execute-phase {phase}` + `/gsd:verify-work`. STOP here. |
| summaries = plans, current < highest phase | **B: Phase done** | Show completion, suggest `/gsd:plan-phase {Z+1}` + `/gsd:verify-work {Z}` + `/gsd:discuss-phase {Z+1}` |
| summaries = plans, current = highest phase | **C: Milestone done** | Show banner, suggest `gsd_run query milestone.next-step "${MILESTONE_VERSION}" ${GSD_WS:+--ws=${GSD_WS##* }} --pick next_command` (when the route is gap closure, show `gsd_run query milestone.next-step "${MILESTONE_VERSION}" ${GSD_WS:+--ws=${GSD_WS##* }} --pick next_action` instead) + `/gsd:verify-work` + `/gsd:phase` |

Route C names no milestone command of its own: the query routes to the audit (none yet, a stale one,
or an unreadable status), to gap closure (the audit found gaps) or to the close (passed, tech debt).
