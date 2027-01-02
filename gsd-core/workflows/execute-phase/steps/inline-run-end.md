# End of an inline run (#7387)

Read and follow this fragment from `execute-phase.md` (`check_interactive_mode`, `initialize` or
`cross_ai_delegation`), in a run with `--interactive` or with `COPILOT_SEQUENTIAL`: after the last plan, and at
once when the user picks Stop, stops in the middle of a plan or aborts a cross-AI delegation. Start no further
plan here and ask the user nothing new.

## Read the index again

The read of `discover_and_group_plans` is old: it predates each SUMMARY this run wrote. Run this block.

```bash
gsd_run query phase-plan-index @run:phase --incomplete --run {run}
```

The verb prints one line for each plan without a completion record. The line has `id`, `wave`, `ready`, `blocked_by`,
`unresolved_dependencies` and `gap_closure`. The last line is `END OF INCOMPLETE PLANS`.

Output without its last line, `END OF INCOMPLETE PLANS`, is cut: run the block again with its output sent to
a file named by `mktemp`, read that file to its end and remove it.

A block that fails ends the run: a failed read never counts as nothing left, so never verify. Print the report
under `## Decide`, heading unchanged, with the error as the reason in place of the plans, and do what its list
says. The `--gaps-only` stop below ends the same way.

## Decide

The lines above that line are the plans without a completion record (no SUMMARY.md, or `status: blocked`). A
plan this run counts as failed (`## Self-Check: FAILED`, or a failure the user continued past) is left too, though it has a SUMMARY: add it.

Which of them count for this run:

- with `--gaps-only`, only one with `gap_closure: true` (a line with no `gap_closure` key is the same STOP as
  in `discover_and_group_plans`, never an empty selection);
- with `--wave N`, only one whose `wave` is N;
- with both flags, only one that meets both; with neither, every one.

**No plan that counts is left:** if other plans are incomplete, first name their ids in one line. Then:

- with `--wave N`, when an incomplete plan is left, this file ends the run. With `--gaps-only`, only a gap plan
  counts. Then read `execute-phase/steps/partial-wave.md` for its wording and its commands. Print
  the `## Wave {WAVE_FILTER} Complete` report of `handle_partial_wave_execution`, next commands included, but
  do not run that file's index read: the list above already answers it. Do not verify, leave the phase open, and exit.
- otherwise, go on to `aggregate_results` and verification as usual. Do not read `partial-wave.md` then,
  also when `execute-phase.md` says to read it after `aggregate_results`: the list above already answers it.

**Plans that count are left:** this file ends the run, with `--wave` too, and `partial-wave.md` is not read for
it. Print the report below instead of the `aggregate_results` one. Keep the words `Execution Stopped` in
English whatever `response_language` is. Name each of these plans with the first reason that fits:

- failed (if it has a SUMMARY that is not `status: blocked`, say that a later run skips it while that file
  exists);
- blocked by halted `{blocked_by}`;
- skipped by the user;
- stopped by the user before or during it (an aborted cross-AI delegation included);
- waiting on incomplete predecessors `{unresolved_dependencies}`;
- ready now because its predecessor finished in this run;
- otherwise, what kept it from finishing.

Then:

- Do NOT run `verify_phase_goal`, and do NOT mark the phase complete in ROADMAP or STATE.
- Then exit: skip the rest of `execute-phase.md`.
- The command to continue comes from the run record, which keeps the flags of this run. Get it with this block and
  write the line it prints for `{continue_command}`:

```bash
gsd_run run resume-command --run {run}
```

```markdown
## Phase {X}: {Name} Execution Stopped

{each plan id that counts with its reason, or the error}

{continue_command}    # Continue
```
