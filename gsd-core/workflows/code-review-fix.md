@~/.claude/gsd-core/references/response-language-directive.md

<purpose>
Apply the findings of `REVIEW.md` with the `gsd-code-fixer` agent. With `--auto`, review again and fix again, up to 3 passes. The verbs keep the count of the passes, commit `REVIEW-FIX.md` one time and write the summary.
</purpose>

<required_reading>
@~/.claude/gsd-core/references/run-context.md
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<available_agent_types>
- gsd-code-fixer: Applies fixes to code review findings
- gsd-code-reviewer: Reviews source files for bugs and issues
</available_agent_types>

<process>

<step name="initialize">
Start the run of `code-review` as `run-context.md` says. The line `--fix` comes after the arguments, so this run always fixes.

```bash
gsd_run run start code-review --stdin <<'GSD_RUN_{random}'
{arguments} --fix
GSD_RUN_{random}
```

The arguments hold one phase number, with `--all`, `--auto` or both. When `code-review.md` started this workflow, they also hold `--run` with its run. The run record then keeps each flag (#7696).

Keep `run` as `{run}`. Keep `values.phase` as `{phase}`, `values.all`, `values.auto` and `derived.workstream_args` as `{workstream_args}`.

Then read the values of the phase.

```bash
gsd_run query init.code-review --run {run}
```

If the answer starts with `@file:`, read that file. Keep `phase_found`, `phase_dir` and `phase_number`.

Parse JSON for: `fixer_model`, `agent_skills_fixer`, `reviewer_model`, `agent_skills_reviewer`, `reviewer_contributions` and `finish_owed`. The two models are the ones that `resolve-model` gives, so `model_overrides` apply (#2072).

If `phase_found` is false, show this error, run step `end_run` and exit:

```text
Error: Phase {phase} not found. Run /gsd:progress to see available phases.
```

This check runs before the config gate, so a user sees a wrong phase first.
</step>

<step name="check_config_gate">
`workflow.code_review` is the on/off toggle of the capability. It is independent of `workflow.code_review_point`.

```bash
gsd_run query config-get workflow.code_review --default true --raw --run {run} || exit
```

If the call fails, show its message and make the `lane-evidence-clear` call of this step, so that no later run reads the evidence (#5019). Then stop. Do not run `run end`.

If the answer is not `true`, show this line:

```text
Code review fix skipped (code-review capability inactive)
```

When `finish_owed` of `init.code-review` is true, a fix of this run is not finished. Do not spawn an agent. Go to step `record_disposition` and continue from there, so that the fix gets its finish.

Without an owed finish, remove the lane evidence that an earlier review left (#5019), run step `end_run` and exit.

```bash
gsd_run lane-evidence-clear --run {run}
```

The default is active. Skip the fix only when the configuration turns it off.
</step>

<step name="spawn_fixer">
One verb prepares the first pass.

```bash
gsd_run query review.fix-start --run {run}
```

The verb refuses a review artifact that is a link. A phase without `REVIEW.md` is a failed call. Do not run a review for the user, because the user must ask for it.

A second call of one run takes up the stored step, with `resumed` true. It does not run an agent whose result is there. It does not lower the count (#7610). A fix that was started also needs its finish after a new review.

Show each line of `messages`. A report with status `clean` or `skipped` can have earlier open findings (#6699). The verb carries them into this pass.

| `action` | Do this |
|---|---|
| `fix` | Make the fixer call below, with the `iteration` of the answer. |
| `review` | Go to step `auto_iteration_loop` and do what this answer says. |
| `ended` | The fix has ended. Go to step `record_disposition`. |
| `done` | There is nothing to fix. Run step `end_run` and exit. |

The answer also holds `phase_dir`, `padded_phase`, `review_path`, `fix_report_path`, `fix_scope`, `iteration`, `depth`, `files`, `files_note` and `carried_findings_path`. Each placeholder of the fixer prompt is the field of the same name.

| Placeholder | Value |
|---|---|
| `{fixer_model}` | `fixer_model` of `init.code-review` |
| `{CARRIED_PATH}` | `carried_findings_path`. With `none`, drop its two lines. |
| `${REVIEW_PATH}`, `${PHASE_DIR}`, `${PADDED_PHASE}` | `review_path`, `phase_dir`, `padded_phase` |
| `${FIX_SCOPE}`, `${FIX_REPORT_PATH}`, `${ITERATION}` | `fix_scope`, `fix_report_path`, `iteration` |
| `{files_note}` | `files_note`. Omit its line when it is empty. |
| `{GSD_WS}` | `{workstream_args}` without its first space |
| `${AGENT_SKILLS_FIXER}` | `agent_skills_fixer` of `init.code-review` |

The older report is moved aside first, so it cannot prove this pass (#7304).

The agent runs in a subagent. It returns no output until it is done, about 1 to 5 minutes. This is expected, not a freeze.

<!-- #2508 runtime-aware-dispatch -->

> **Runtime-aware dispatch (#2508 Phase 4).** GSD workflows dispatch specialized subagents by role. On a built-in-only runtime (kimi-code), resolve the role first with `gsd_run query resolve-dispatch-type --requested <role> --raw --run {run}`. The persona rides `${AGENT_SKILLS_<ROLE>}`. See @~/.claude/gsd-core/references/runtime-aware-dispatch.md.

<!-- #2517 model-omit-on-inherit -->

> **Model omission (#2517).** Omit the `model` parameter entirely when the value it would carry (`fixer_model`, `reviewer_model`) is `"inherit"` or empty. An empty value 404s on runtimes without native tier aliases — the default on non-Claude runtimes. Omitting it inherits the orchestrator's model. See @~/.claude/gsd-core/references/model-profile-resolution.md.

```text
Agent(subagent_type="gsd-code-fixer", model="{fixer_model}", prompt="
<required_reading>
${REVIEW_PATH}
{CARRIED_PATH}
</required_reading>

<config>
phase_dir: ${PHASE_DIR}
padded_phase: ${PADDED_PHASE}
review_path: ${REVIEW_PATH}
carried_findings_path: {CARRIED_PATH}
fix_scope: ${FIX_SCOPE}
fix_report_path: ${FIX_REPORT_PATH}
iteration: ${ITERATION}
</config>
{files_note}
<workstream>GSD_WS="{GSD_WS}"</workstream>

Read REVIEW.md findings, apply fixes, commit each atomically, write REVIEW-FIX.md. Do NOT commit REVIEW-FIX.md (orchestrator handles that).
${AGENT_SKILLS_FIXER}")
```

> **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available.

**Agent failure handling:**

If Agent() fails, show this error:

```text
Error: Code fix agent failed: {error_message}
```

When `iteration` is more than 1, do what step `auto_iteration_loop` says for a failed agent. Else do not start the loop and do not run step `record_disposition`. Run the finishing call with `--agent-failed`:

```bash
gsd_run query review.fix-finish --run {run} --agent-failed
```

It makes no commit and removes no `.iterN.md` backup. It removes the carried file and the lane evidence. With no report, it restores the report of an earlier run. Its messages say what may be committed and give the retry command. Then run step `present_results`.
</step>

<step name="auto_iteration_loop">
This step runs only if `values.auto` is true.

`workflow.code_review` passed. The verb keeps the count of the passes, so a new shell does not lose it (#7610). The limit is 3 passes, and the first fix pass is pass 1.

After a fixer returns, ask with `--after fix`. After a reviewer returns, ask with `--after review`. The answer holds `action`, `message` and the same fields as `review.fix-start`. Show `message`. Then do what `action` says. A `review` answer of `review.fix-start` starts this table at once.

| `action` | Do this | Then ask |
|---|---|---|
| `review` | Make the re-review call below. | `--after review` |
| `fix` | Make the re-fix call below. | `--after fix` |
| `done` | Leave this step. | nothing |

After the reviewer returns:

```bash
gsd_run query review.fix-loop --run {run} --after review
```

After the fixer returns:

```bash
gsd_run query review.fix-loop --run {run} --after fix
```

Read each answer the same way, until `action` is `done`. The verb copies the review to an `.iterN.md` backup, moves the fix report to one, carries the earlier findings and checks the finding ids. Out-of-scope findings never reach `clean`, so only `findings_in_scope` 0 proves that no work is left (#4100).

ORCHESTRATOR RULE — CODEX RUNTIME: after either `Agent()` call, stop working on this task. Wait for the result of the subagent. Read no more files, edit no code and run no related tests.

Each agent runs about 1 to 5 minutes with no output. This is expected, not a freeze. If an agent fails, leave the loop and go to step `record_disposition`. The finishing call then has no `--agent-failed`, because the earlier passes made fixes.

A re-review takes its values from the last answer of the loop:

| Placeholder | Value |
|---|---|
| `{reviewer_model}` | `reviewer_model` of `init.code-review` |
| `${EXTERNAL_EVIDENCE_BLOCK}` | `lane_evidence` and one empty line. Nothing when it is empty (#5019). |
| `${REVIEW_DEPTH}` | `depth` |
| `${PHASE_DIR}`, `${REVIEW_PATH}` | `phase_dir`, `review_path` |
| `{id_seed}` | `id_seed`. Omit its line when it is empty. |
| `{files_note}` | `files_note`. Omit its line when it is empty. |
| `${FILES_CONFIG}` | the line `files:` and one line `  - <file>` for each entry of `files`. Nothing when `files` is empty. |
| `{GSD_WS}` | `{workstream_args}` without its first space |
| `${AGENT_SKILLS_REVIEWER}` | `agent_skills_reviewer` of `init.code-review` |
| `${REVIEWER_CONTRIBUTIONS}` | `reviewer_contributions` of `init.code-review` |

`files` is the list of the first review, so the scope does not change between passes. The verbs list the backups themselves, so no shell glob differs between bash and zsh (#2962). When `files` is empty, the reviewer reviews the whole phase. The rules of the last row are in `gsd-core/workflows/code-review/steps/reviewer-rules.md` (#6915).

**Re-review dispatch** (every iteration):

```text
Agent(subagent_type="gsd-code-reviewer", model="{reviewer_model}", prompt="
${EXTERNAL_EVIDENCE_BLOCK}<config>
depth: ${REVIEW_DEPTH}
phase_dir: ${PHASE_DIR}
review_path: ${REVIEW_PATH}
id_seed: {id_seed}
${FILES_CONFIG}
</config>
{files_note}
<workstream>GSD_WS="{GSD_WS}"</workstream>

Re-review the phase at ${REVIEW_DEPTH} depth. Write findings to ${REVIEW_PATH}.
Do NOT commit the output — the orchestrator handles that.
${AGENT_SKILLS_REVIEWER}${REVIEWER_CONTRIBUTIONS:+

${REVIEWER_CONTRIBUTIONS}}")
```

**Re-fix dispatch.** The placeholders are the ones of `spawn_fixer`, with the values of the last answer. With `none` as the carried path, drop its two lines.

```text
Agent(subagent_type="gsd-code-fixer", model="{fixer_model}", prompt="
<required_reading>
${REVIEW_PATH}
{CARRIED_PATH}
</required_reading>

<config>
phase_dir: ${PHASE_DIR}
padded_phase: ${PADDED_PHASE}
review_path: ${REVIEW_PATH}
carried_findings_path: {CARRIED_PATH}
fix_scope: ${FIX_SCOPE}
fix_report_path: ${FIX_REPORT_PATH}
iteration: ${ITERATION}
</config>
{files_note}
<workstream>GSD_WS="{GSD_WS}"</workstream>

Read REVIEW.md findings, apply fixes, commit each atomically, write REVIEW-FIX.md. Do NOT commit REVIEW-FIX.md.
${AGENT_SKILLS_FIXER}")
```

With --auto, read `gsd-core/workflows/code-review-fix/auto-loop-design.md` too.
</step>

<step name="commit_fix_report">
`REVIEW-FIX.md` is committed one time, after all the passes. The finishing call of step `cleanup_iteration_backups` commits it, so this step runs no command.

A report without a `status` field is not committed. In `--auto`, the commit also holds `REVIEW.md` (#3190, #5527). With `commit_docs` off, nothing is committed.
</step>

<step name="record_disposition">
**Reconcile the per-finding disposition ledger, now that REVIEW-FIX.md exists.** Read and execute
`gsd-core/workflows/execute-phase/steps/code-review-disposition.md`. It consumes `PHASE_DIR` and `PHASE_NUMBER`. They are `phase_dir` and `phase_number` of the `init.code-review` answer. Its `GSD_WS` is `{workstream_args}` without its first space.

The step is advisory and never blocks. It runs before the backups go, because it reads them. A second render that changes nothing writes no file.
</step>

<step name="cleanup_iteration_backups">
One verb finishes the run. Run it after `record_disposition`, because it removes files that the ledger reads.

```bash
gsd_run query review.fix-finish --run {run}
```

It removes the carried file, commits the report and removes the lane evidence (#5019). In `--auto`, it removes the `.iterN.md` backups when the last review is `clean`. Else it keeps them and commits them (#3190, #5506).
</step>

<step name="present_results">
Show each line of `messages` from that answer, without changes. The summary holds the fix scope, the counts, the status and the next step. A missing fix report gives a warning and the retry command.

Then run step `end_run`.
</step>

<step name="end_run">
Run this step last, also when the workflow itself stops. Do not run it after a failed call.

```bash
gsd_run run end --run {run}
```
</step>

</process>

<platform_notes>
**Windows:** use Git Bash or WSL. Native PowerShell is not supported.
</platform_notes>

<success_criteria>
- [ ] Phase validated before config gate check
- [ ] Capability gate checked (`workflow.code_review` config key)
- [ ] REVIEW.md existence checked by `review.fix-start`
- [ ] Agent spawned with correct config (review_path, fix_scope, fix_report_path)
- [ ] Agent failure handled with partial-success awareness (some fix commits may exist)
- [ ] --auto iteration loop respects 3-iteration cap
- [ ] --auto re-review uses persisted file scope (not lost between iterations)
- [ ] REVIEW-FIX.md committed ONCE after all iterations (not per-iteration)
- [ ] Missing fix report handled with explicit message in present_results
- [ ] Results presented inline with next step suggestion
</success_criteria>
