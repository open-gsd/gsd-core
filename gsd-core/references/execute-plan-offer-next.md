# Execute-Plan Offer Next

The route table `execute-plan.md`'s `offer_next` step applies after a plan completes (#6724). Run it
after the `PHASE_STATE` block there, in the same shell that set
`GSD_WS`. `{milestone_version}` below is the `milestone_version` of the `init_context` JSON,
written single-quoted (`'` as `'\''`).

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

| Condition | Route | Action |
|-----------|-------|--------|
| `incomplete` | **A: More plans** | Run the query again with `--pick open_plans` and take the next plan it lists — skip any whose `plan_id` matches a non-terminal async-job manifest (`external_job_waiting`; see `identify_plan`). Yolo: auto-continue. Interactive: show next plan, suggest `/gsd:execute-phase {phase}` + `/gsd:verify-work`. A listed plan whose SUMMARY says `status: blocked` is never auto-continued: show its blocker and stop (clear it and run the plan again, or retire it with `status: superseded`). STOP here. |
| anything else, or nothing | **Stop** | Run the query again without `--pick` and show its output. Never read it as done. |
| `complete`, current < highest phase | **B: Phase done** | Show completion, suggest `/gsd:plan-phase {Z+1}` + `/gsd:verify-work {Z}` + `/gsd:discuss-phase {Z+1}` |
| `complete`, current = highest phase | **C: Milestone done** | Show banner, suggest `: "${GSD_WS?}"; MILESTONE_VERSION='{milestone_version}'; gsd_run query milestone.next-step "${MILESTONE_VERSION}" ${GSD_WS:+--ws=${GSD_WS##* }} --pick next_command` (when the route is gap closure, show `: "${GSD_WS?}"; MILESTONE_VERSION='{milestone_version}'; gsd_run query milestone.next-step "${MILESTONE_VERSION}" ${GSD_WS:+--ws=${GSD_WS##* }} --pick next_action` instead) + `/gsd:verify-work` + `/gsd:phase` |

Routes A and B need no milestone version. In route C only: when `milestone_version` is null, say
that the milestone version is unknown and stop; never ask for a next step with "null".

Route C names no milestone command of its own: the query routes to the audit (none yet, a stale one,
or an unreadable status), to gap closure (the audit found gaps) or to the close (passed, tech debt).
