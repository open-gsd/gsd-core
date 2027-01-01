@~/.claude/gsd-core/references/response-language-directive.md

@~/.claude/gsd-core/references/run-context.md

<purpose>
Add a new integer phase to the end of the current milestone in the roadmap. Automatically calculates next phase number, creates phase directory, and updates roadmap structure.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

<step name="parse_arguments">
Start the run as `run-context.md` says:

```bash
gsd_run run start add-phase --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

The verb reads `--ws <name>` and keeps the other words as `values.description`. A missing description is refused:

```
ERROR: Phase description required
Usage: /gsd:phase "<description>"
Example: /gsd:phase "Add authentication system"
```
</step>

<step name="init_context">
Load phase operation context:

```bash
gsd_run query init.phase-op 0 --run {run}
```

Check `roadmap_exists` from init JSON. If false:
```
ERROR: No roadmap found (.planning/ROADMAP.md)
Run /gsd:new-project to initialize.
```
Run the `end_run` step and exit.
</step>

<step name="add_phase">
**Delegate the phase addition to `gsd_run query phase.add`:**

```bash
gsd_run query phase.add --run {run} @run:description
```

The CLI handles:
- Finding the highest existing integer phase number
- Calculating next phase number (max + 1)
- Generating slug from description
- Creating the phase directory (`{planning_root}/phases/{NN}-{slug}/`) (`{planning_root}`: the active scope's root, from `planning.inspect`)
- Inserting the phase entry into ROADMAP.md with Goal, Depends on, and Plans sections

The `**Depends on**` line is machine-read: write either `Nothing` with no phase references, or a plain list such as `Phase 4, Phase 5` — rationale belongs in `**Goal:**` or the Overview, not on that line.

If the step exits non-zero, print its error and stop; run no later step. Otherwise extract from result: `phase_number`, `padded`, `name`, `slug`, `directory`.

**If result includes a `warning` field:** the description read as goal-shaped (long and/or multi-sentence) rather than title-shaped, and was written verbatim as the `### Phase N:` header. The phase was still created — surface the warning to the user and suggest a short title with the detail moved to `**Goal:**` in ROADMAP.md.
</step>

<step name="update_project_state">
Append the Roadmap Evolution entry with the handler (never raw `Edit`/`Write` on STATE.md). It creates the section if missing:

```bash
gsd_run query state.add-roadmap-evolution --run {run} --phase {phase_number} --action added --note @run:description
```
</step>

<step name="completion">
Present completion summary:

```
Phase {N} added to current milestone:
- Description: {description}
- Directory: {directory}/
- Status: Not planned yet

Roadmap updated: {roadmap_path}

---

## ▶ Next Up — [${PROJECT_CODE}] ${PROJECT_TITLE}

**Phase {N}: {description}**

`/clear` then:

`/gsd:plan-phase {N}{workstream_args}`

---

**Also available:**
- `/gsd:phase "<description>"` — add another phase
- Review roadmap

---
```
</step>

<step name="end_run">
```bash
gsd_run run end --run {run}
```
</step>

</process>

<success_criteria>
- [ ] `gsd_run query phase.add` executed successfully
- [ ] Phase directory created
- [ ] Roadmap updated with new phase entry
- [ ] STATE.md updated with roadmap evolution note
- [ ] User informed of next steps
</success_criteria>
