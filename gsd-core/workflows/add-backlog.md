@~/.claude/gsd-core/references/response-language-directive.md

@~/.claude/gsd-core/references/run-context.md

# Add Backlog Item Workflow

Invoked by `/gsd:capture --backlog` (`commands/gsd/capture.md`).

Adds an idea to the ROADMAP.md backlog parking lot using 999.x numbering. Backlog items
are unsequenced ideas that aren't ready for active planning — they live outside the normal
phase sequence and accumulate context over time.

<process>

## Step 1: Start the run

Start the run as `run-context.md` says:

```bash
gsd_run run start add-backlog --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

An empty description is refused, and nothing is created. Then read the file at `{roadmap_path}` and check for existing backlog entries.

## Step 2: Find next backlog number

```bash
gsd_run query phase.next-decimal 999 --raw --run {run}
```

The answer is `{next}`. If no 999.x phases exist yet, `phase.next-decimal` returns `999.1`. Sparse numbering
is fine (e.g. 999.1, 999.3) — always use `phase.next-decimal`, never guess.

Before you write a file, check the settings. This call refuses a `project_code` that is not permitted, and
writes no file. If it gives an error, stop and write nothing.

```bash
gsd_run query init.quick-batch --run {run} >/dev/null
```

## Step 3: Write ROADMAP entry

**Write the ROADMAP entry BEFORE creating the directory.** Directory existence is a
reliable indicator that the phase is already registered, which prevents false duplicate
detection in any hook that checks for existing 999.x directories (#2280).

Add under a `## Backlog` section of `{roadmap_path}`. If the section does not exist, create it at the end
of ROADMAP.md:

```markdown
## Backlog

### Phase {next}: {description} (BACKLOG)

**Goal:** [Captured for future planning]
**Requirements:** TBD
**Plans:** 0 plans

Plans:
- [ ] TBD (promote with /gsd:review-backlog when ready)
```

## Step 4: Create the phase directory

The verb adds the `project_code` prefix, as each other phase-creation path does. It also writes `.gitkeep`.

```bash
gsd_run query scaffold phase-dir --phase {next} --name @run:description --gitkeep --run {run}
```

Keep `directory` from the answer.

## Step 5: Commit

```bash
gsd_run query commit "docs: add backlog item {next} — @run:description" --files "@run:roadmap_path" "{directory}/.gitkeep" --run {run}
```

With `reason` `skipped_no_git_in_project_folder`, tell the user that the records stay uncommitted.

## Step 6: Report

```
## 📋 Backlog Item Added

Phase {next}: {description}
Directory: {directory}/

This item lives in the backlog parking lot.
Use /gsd:discuss-phase {next} to explore it further.
Use /gsd:review-backlog to promote items to active milestone.
```

## Step 7: End the run

```bash
gsd_run run end --run {run}
```

</process>

<notes>
- 999.x numbering keeps backlog items out of the active phase sequence
- Phase directories are created immediately so /gsd:discuss-phase and /gsd:plan-phase work on them
- No `Depends on:` field — backlog items are unsequenced by definition
- Sparse numbering is fine (999.1, 999.3) — always uses next-decimal
- Promote backlog items to the active milestone with /gsd:review-backlog
</notes>
