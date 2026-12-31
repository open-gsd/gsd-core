<step name="handle_partial_wave_execution">
If `WAVE_FILTER` was used, run plan discovery again after execution:

```bash
gsd_run query phase-plan-index @run:phase --run {run}
```

Apply the same "incomplete" filtering rules as earlier:
- ignore plans with `has_summary: true`
- if `--gaps-only`, only consider `gap_closure: true` plans (a plan object with no `gap_closure` key is the same STOP as in `discover_and_group_plans`, never an empty selection)

**If incomplete plans still remain anywhere in the phase:**
- STOP here
- Do NOT run phase verification
- Do NOT mark the phase complete in ROADMAP/STATE
- Get the two commands from the run record, which keeps the flags of this run. The first one continues the remaining waves:

```bash
gsd_run run resume-command --run {run} --without --wave
```

The second one runs the next wave. Write the number of that wave for `{wave_number}`. Do not run this block after the last wave:

```bash
gsd_run run resume-command --run {run} --with "--wave {wave_number}"
```

- Present the report with the two printed lines for `{continue_command}` and `{next_wave_command}`:

```markdown
## Wave {WAVE_FILTER} Complete

Selected wave finished successfully. This phase still has incomplete plans, so phase-level verification and completion were intentionally skipped.

{continue_command}     # Continue remaining waves
{next_wave_command}    # Run the next wave explicitly
```

Do not end the run. Both commands name it, and only its record keeps a value that a command cannot carry.

**If no incomplete plans remain after the selected wave finishes:**
- continue with the normal phase-level verification and completion flow below
- this means the selected wave happened to be the last remaining work in the phase
</step>
