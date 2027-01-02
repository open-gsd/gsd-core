@~/.claude/gsd-core/references/response-language-directive.md

@~/.claude/gsd-core/references/run-context.md

<purpose>
Remove an unstarted future phase from the project roadmap, delete its directory, renumber all subsequent phases to maintain a clean linear sequence, and commit the change. The git commit serves as the historical record of removal.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

<step name="parse_arguments">
Start the run as `run-context.md` says:

```bash
gsd_run run start remove-phase --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

The verb reads the phase number into `values.phase` (integer or decimal), written below as `{target}`. `--ws <name>` is not part of it.
- Example: `/gsd:phase --remove 17` → phase = 17
- Example: `/gsd:phase --remove 16.1` → phase = 16.1

If no argument is provided, the verb refuses the call:

```
ERROR: Phase number required
Usage: /gsd:phase --remove <phase-number>
Example: /gsd:phase --remove 17
```
</step>

<step name="init_context">
Load phase operation context:

```bash
gsd_run query init.phase-op @run:phase --run {run}
```

Extract: `phase_found`, `phase_dir`, `phase_number`, `commit_docs`, `roadmap_exists`, `state_path`, `roadmap_path`.

Also read the files at `state_path` and `roadmap_path` for parsing current position.
</step>

<step name="validate_future_phase">
Verify the phase is a future phase (not started):

1. Compare target phase to current phase from STATE.md
2. Target must be > current phase number

If target <= current phase:

```
ERROR: Cannot remove Phase {target}

Only future phases can be removed:
- Current phase: {current}
- Phase {target} is current or completed

To abandon current work, use /gsd:pause-work instead.
```

Run the `end_run` step and exit.
</step>

<step name="confirm_removal">
Present removal summary and confirm. When `phase_dir` is empty (the phase is only in the roadmap), write `Delete: no directory`:

```
Removing Phase {target}: {Name}

This will:
- Delete: {phase_dir}/
- Renumber all subsequent phases
- Update: ROADMAP.md, STATE.md

Proceed? (y/n)
```

Wait for confirmation. If the user says no, run the `end_run` step and exit.

After a yes, store the phase name. It is data: put it only inside the quoted heredoc, as `run-context.md` says.

```bash
gsd_run run set --run {run} --key phase_name --stdin <<'GSD_NAME_{random}'
{original-phase-name}
GSD_NAME_{random}
```
</step>

<step name="execute_removal">
**Delegate the entire removal operation to `gsd_run query phase.remove`:**

```bash
gsd_run query phase.remove @run:phase --run {run}
```

If a refusal offers `--force`, ask the user first and run this only on a yes. On a no, do not commit: run the `end_run` step and exit. If there is a different refusal, or the removal stops part way, show the message and stop. Do not commit and do not run `run end`. The run stays, so the user can continue it when the cause is gone.

```bash
gsd_run query phase.remove @run:phase --force --run {run}
```

The CLI handles:
- Deleting the phase directory
- Renumbering all subsequent directories (in reverse order to avoid conflicts)
- Renaming all files inside renumbered directories (PLAN.md, SUMMARY.md, etc.)
- Updating ROADMAP.md (removing section, renumbering all phase references, updating dependencies)
- Updating STATE.md (decrementing phase count)

Extract from result: `removed`, `directory_deleted`, `renamed_directories`, `renamed_files`, `roadmap_updated`, `state_updated`.

If `directory_left_behind` is present, the phase is removed but that folder is not. Ask the user to deal with `directory_left_behind.path` by hand (the warning says why it stayed). If its `git_ignored` is `false`, do not commit: run the `end_run` step. Otherwise go on. Treat `roadmap_copy_left_behind` (a file) the same way.
</step>

<step name="commit">
Stage and commit the removal. The commit takes the planning directory of the run. With `--ws`, this is only the directory of the workstream.

```bash
gsd_run query commit "chore: remove phase @run:phase (@run:phase_name)" --files "@run:planning_root" --run {run}
```

With `reason` `skipped_no_git_in_project_folder`, tell the user that the records stay uncommitted.

The commit message preserves the historical record of what was removed.
</step>

<step name="completion">
Present completion summary. When `phase_dir` is empty, write `Deleted: no directory`:

```
Phase {target} ({original-name}) removed.

Changes:
- Deleted: {phase_dir}/
- Renumbered: {N} directories and {M} files
- Updated: ROADMAP.md, STATE.md
- Committed: chore: remove phase {target} ({original-name})

---

## What's Next

Would you like to:
- `/gsd:progress` — see updated roadmap status
- Continue with current phase
- Review roadmap

---
```
</step>

<step name="end_run">
Run this step last, also after a declined question.

```bash
gsd_run run end --run {run}
```
</step>

</process>

<anti_patterns>

- Don't remove completed phases (have SUMMARY.md files) without --force
- Don't remove current or past phases
- Don't manually renumber — use `gsd_run query phase.remove` which handles all renumbering
- Don't add "removed phase" notes to STATE.md — git commit is the record
- Don't modify completed phase directories
</anti_patterns>

<success_criteria>
Phase removal is complete when:

- [ ] Target phase validated as future/unstarted
- [ ] `gsd_run query phase.remove` executed successfully
- [ ] Changes committed with descriptive message
- [ ] User informed of changes
</success_criteria>
