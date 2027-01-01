<step name="handle_partial_wave_execution">
From the caller: `PHASE_NUMBER`.

If `WAVE_FILTER` was used, re-run plan discovery after execution. (A plain run re-reads at every wave boundary instead, and stops by the rule in `execute-phase/steps/wave-refresh.md`, #5966.)

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
# `@file:<path>` stands for the JSON in that file (an index over 50,000 characters): print the file.
POST_PLAN_INDEX=$(gsd_run query phase-plan-index "${PHASE_NUMBER}" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
if [[ "$POST_PLAN_INDEX" == @file:* ]]; then cat "${POST_PLAN_INDEX#@file:}"; else printf '%s\n' "$POST_PLAN_INDEX"; fi
```

If any of that output was cut or shortened, run the block again with its output sent to a file. Read the file to its end before filtering: a plan the cut hides would read as one that does not exist.

Apply the same "incomplete" filtering rules as earlier:
- ignore plans with `has_summary: true`
- if `--gaps-only`, only consider `gap_closure: true` plans (a plan object with no `gap_closure` key is the same STOP as in `discover_and_group_plans`, never an empty selection)

**If a failure in the wave is unresolved** (a plan failed, no retry completed it, and the user did not choose
to continue): the run ended at step 9 of `execute_waves`, whatever the index lists: it can count a failed
plan that wrote a `SUMMARY.md` as complete, so no case below applies.
- Do NOT run phase verification
- Do NOT mark the phase complete in ROADMAP/STATE
- Name each failed plan, in the report and footer of § When the run stops in
  `gsd-core/workflows/execute-phase/steps/wave-refresh.md`. If step 9 did not print them, do it now.

**Otherwise, if step 1 skipped a plan of wave {WAVE_FILTER} for its external job, or because the user chose to
`mark-and-skip` it** (with `--gaps-only`, only a plan that filter keeps counts): the wave is not finished, so neither
case below applies. The run ends by the rule in `gsd-core/workflows/execute-phase/steps/ready-wave-gate.md`.
- Do NOT run phase verification
- Do NOT mark the phase complete in ROADMAP/STATE
- Name each skipped plan with its reason, in the report headed `Execution Stopped` that the rule describes. If the
  run has not printed it yet, do it now.

**Otherwise, if incomplete plans still remain anywhere in the phase:**
- STOP here
- Do NOT run phase verification
- Do NOT mark the phase complete in ROADMAP/STATE
- Present the footer below, with `--gaps-only` in place of `{gaps_flag}` when this run had it, and nothing otherwise.
  Add `--cross-ai` or `--no-cross-ai` after it when this run had one:

```markdown
## Wave {WAVE_FILTER} Complete

Selected wave finished successfully. This phase still has incomplete plans, so phase-level verification and completion were intentionally skipped.

/gsd:execute-phase {phase} {gaps_flag} ${GSD_WS}                # Continue remaining waves
/gsd:execute-phase {phase} --wave {next} {gaps_flag} ${GSD_WS}  # Run the next wave explicitly
```

**Otherwise, if no incomplete plans remain after the selected wave finishes:**
- continue with the normal phase-level verification and completion flow below
- this means the selected wave happened to be the last remaining work in the phase
</step>
