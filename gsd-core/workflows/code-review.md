@~/.claude/gsd-core/references/response-language-directive.md

<purpose>
Review the source files that changed in a phase for bugs, security issues and code quality problems. The verbs compute the file scope and check the report. The `gsd-code-reviewer` agent writes `REVIEW.md`. With `--fix`, `code-review-fix.md` continues the same run after the review.
</purpose>

<required_reading>
@~/.claude/gsd-core/references/run-context.md
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<available_agent_types>
- gsd-code-reviewer: Reviews source files for bugs and quality issues
- gsd-code-fixer: Applies fixes to code review findings (used via dispatch_fix → code-review-fix.md when --fix is passed)
</available_agent_types>

<process>

<step name="initialize">
Start the run as `run-context.md` says. This is the only call that reads the arguments.

```bash
gsd_run run start code-review --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

The arguments hold one phase number. The optional flags are `--depth`, `--files`, `--fix`, `--all`, `--auto` and the reviewer-lane flags. `--all` and `--auto` set `--fix`.

The verb refuses an unknown flag, and `--depth` or `--files` without a value (#6237, #7696). A refused call stops the workflow, so no flag is lost without a message.

Keep `run` as `{run}`. Keep `values.phase` as `{phase}` and `derived.workstream_args` as `{workstream_args}`.

Then read the values of the phase.

```bash
gsd_run query init.code-review --run {run}
```

If the answer starts with `@file:`, read that file. Keep `phase_found`, `phase_dir`, `phase_number`, `commit_docs`, `fallow_enabled`, `fallow_mcp` and `section_manifest`.

Parse JSON for: `reviewer_model`, `agent_skills_reviewer`, `reviewer_contributions` and `finish_owed`. The model is the one that `resolve-model gsd-code-reviewer` gives, so `model_overrides` apply (#2072).

If `phase_found` is false, show this error, run step `end_run` and exit:

```text
Error: Phase {phase} not found. Run /gsd:progress to see available phases.
```

This check runs before the config gate, so a user sees a wrong phase first.
</step>

<step name="check_config_gate">
`workflow.code_review` is the on/off toggle of the capability. It is independent of `workflow.code_review_point`, so a manual call works with each loop point.

```bash
gsd_run query config-get workflow.code_review --default true --raw --run {run} || exit
```

If the answer is not `true`, show this line:

```text
Code review skipped (code-review capability inactive)
```

When `finish_owed` of `init.code-review` is true, a fix of this run is not finished. Finish it as step `finish_owed_fix` says.

Then remove the lane evidence that an earlier review left (#5019), run step `end_run` and exit.

```bash
gsd_run lane-evidence-clear --run {run}
```

The default is active. Skip the review only when the configuration turns it off.
</step>

<step name="compute_file_scope">
One verb computes the file scope and the depth.

```bash
gsd_run query review.scope --run {run}
```

The answer holds `action`, `source`, `base`, `files`, `depth`, `finish_owed` and `messages`. Show each line of `messages` to the user. Keep `files`, `base` and `depth` for the reviewer prompt.

The scope has three tiers. `--files` comes first and is never widened (#4460). It keeps the base of the start of the phase (#6474). Without it, the lists of the `SUMMARY.md` files come first. The evaluation scope of the phase adds each file that they miss (#2666, #5164). It takes the files of the commits of the phase, not a commit range, so a commit of another phase does not count (#3926, #4563).

After an earlier review, only the later changes are in the scope (#3661). A `--files` entry outside the repository is refused (#6152). Git Bash writes a drive as `/c/`, and the verb reads that form too (#5519).

The verb writes a `~/` name of a `SUMMARY.md` file as a full path. It leaves out planning files. It names each deleted file, because a count can hide the loss of the whole work of the phase.

| `action` | Do this |
|---|---|
| `review` | When `finish_owed` is true, first do step `finish_owed_fix`. Then continue with `structural_pre_pass`. |
| `stop` | Do not spawn an agent. When `finish_owed` is true, do step `finish_owed_fix`. Then run step `end_run` and exit. |
| `fix` | Go to `dispatch_fix` at once, with the same run (#4665). There is no new review and nothing to commit. Do not finish an owed fix first: the fix starts again at its step (#7610). |

A refused `--files` list, an unreadable scope and a wrong depth configuration are failed calls. Stop, as `run-context.md` says. Do not spawn an agent.
</step>

<step name="structural_pre_pass">
Optional structural pass across modules, with fallow. `init.code-review` resolves the gate one time, so this section does not compute the fact that includes it (`state:fallow-enabled` in docs/reference/workflow-fragments.md).

The pass is off by default. `code_quality.fallow.scope` is `phase` or `repo`, and `profile` selects the `--max-crap` limit of fallow.

<!-- gsd:section id="structural-pre-pass" when="state:fallow-enabled" -->
If `section_manifest` is `null` or `"structural-pre-pass"` is in its `included` list: read and execute `gsd-core/workflows/code-review/steps/structural-pre-pass.md`. Otherwise skip — do not read the file.
<!-- /gsd:section -->

If the step did not run or printed nothing, `${STRUCTURAL_FINDINGS_BLOCK}` is empty.
</step>

<step name="dispatch_reviewer_lanes">
Optional external reviewer lanes (#4209). A lane flag such as `--codex` asks that lane to review the same scope beside `gsd-code-reviewer`. The run record holds the lanes. With no lane flag, this call does nothing.

```bash
gsd_run review-lane dispatch-step --run {run}
```

The call reads the files, the base and the depth of `compute_file_scope` from the run. It checks the reviewer-lane trait of the capability for the loop point.

Standard output is one `<external_reviewer_evidence>` element, or nothing. It is `${EXTERNAL_EVIDENCE_BLOCK}` of the reviewer prompt. Show each warning on standard error to the user. A failed lane never gets a raw CLI fallback.

With `--auto`, the verb keeps the evidence for the re-reviews (#5019).
</step>

<step name="spawn_reviewer">
Right before the reviewer, archive the last pass and read the id seed (#6699).

```bash
gsd_run query review.start --run {run}
```

The answer holds `id_seed` and `review_path`. The verb refuses while a finish is owed. Stop after each failed call, and do not spawn the reviewer.

Fill each placeholder of the prompt from an answer of a verb:

| Placeholder | Value |
|---|---|
| `{reviewer_model}` | `reviewer_model` of `init.code-review` |
| `${FILES_TO_READ}` | one line `- <file>` for each entry of `files` of `review.scope` |
| `${STRUCTURAL_FINDINGS_BLOCK}` | standard output of `structural_pre_pass`, or nothing |
| `${EXTERNAL_EVIDENCE_BLOCK}` | standard output of `dispatch_reviewer_lanes`, or nothing |
| `${REVIEW_DEPTH}` | `depth` of `review.scope` |
| `${PHASE_DIR}` | `phase_dir` of `init.code-review` |
| `${REVIEW_PATH}` | `review_path` of `review.start` |
| `{files_note}` | `files_note` of `review.scope`. Omit its line when it is empty. |
| `{id_seed}` | `id_seed` of `review.start`. Omit its line when it is empty. |
| `${DIFF_BASE}` | `base` of `review.scope`. Omit its line when it is empty. Do not derive another base (#3191, #3995). |
| `${CONFIG_FILES}` | one line `  - <file>` for each entry of `files` |
| `{GSD_WS}` | `{workstream_args}` without its first space |
| `${AGENT_SKILLS_REVIEWER}` | `agent_skills_reviewer` of `init.code-review` |
| `${REVIEWER_CONTRIBUTIONS}` | `reviewer_contributions` of `init.code-review` |

For the rules of the last row, read `gsd-core/workflows/code-review/steps/reviewer-rules.md`.

Print: `◆ Spawning code reviewer... (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)`

<!-- #2508 runtime-aware-dispatch -->

> **Runtime-aware dispatch (#2508):** resolve the role first with `gsd_run query resolve-dispatch-type --requested <role> --raw --run {run}`. See @~/.claude/gsd-core/references/runtime-aware-dispatch.md.

<!-- #2517 model-omit-on-inherit -->

> **Model omission (#2517).** Omit the `model` parameter entirely when the value it would carry (`reviewer_model`) is `"inherit"` or empty. An empty value 404s on runtimes without native tier aliases — the default on non-Claude runtimes. Omitting it inherits the orchestrator's model. See @~/.claude/gsd-core/references/model-profile-resolution.md.

```
Agent(subagent_type="gsd-code-reviewer", model="{reviewer_model}", prompt="
<required_reading>
${FILES_TO_READ}
</required_reading>

${STRUCTURAL_FINDINGS_BLOCK}

${EXTERNAL_EVIDENCE_BLOCK}

<config>
depth: ${REVIEW_DEPTH}
phase_dir: ${PHASE_DIR}
review_path: ${REVIEW_PATH}
id_seed: {id_seed}
${DIFF_BASE:+diff_base: ${DIFF_BASE}}
files:
${CONFIG_FILES}
</config>
{files_note}
<workstream>GSD_WS="{GSD_WS}"</workstream>

Review the listed source files at ${REVIEW_DEPTH} depth. Write findings to ${REVIEW_PATH}.
Do NOT commit the output — the orchestrator handles that.
${AGENT_SKILLS_REVIEWER}

${REVIEWER_CONTRIBUTIONS}")
```

> **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available.

**Agent failure handling:**

If the Agent() call fails (agent error, timeout, or exception), show this error:

```text
Error: Code review agent failed: {error_message}

No REVIEW.md created. You can retry with /gsd:code-review {phase}{workstream_args} or check agent logs.
```

Then remove the lane evidence of this review:

```bash
gsd_run lane-evidence-clear --run {run}
```

Do NOT proceed to `commit_review`. Do NOT create a partial or empty REVIEW.md.

Run step `end_run` and exit.
</step>

<step name="commit_review">
After the agent returns, one verb checks `REVIEW.md`, commits it and writes the summary.

```bash
gsd_run query review.accept --run {run}
```

The answer holds `messages`. It names a report that is missing or has no `status` field, and it does not commit such a report. With `commit_docs` on, it commits the report and the earlier passes. It clears the lane evidence that no re-review needs.

With `--fix`, show each line of `messages` and continue with `dispatch_fix`.
</step>

<!-- gsd:section id="dispatch-fix" when="flag:--fix" -->
If `section_manifest` is `null` or `"dispatch-fix"` is in its `included` list: read and execute `gsd-core/workflows/code-review/steps/dispatch-fix.md`. Otherwise skip. Do not read the file, and proceed to `present_results`.
<!-- /gsd:section -->

<step name="present_results">
Show each line of `messages` from `review.accept`, without changes. The summary holds the depth, the files reviewed and the findings of each severity. It holds the Necessity sub-count, which is part of Warning and Info (#4100). It also holds the first issues and the next step.

Then run step `end_run`.
</step>

<step name="finish_owed_fix">
This step runs only when another step sends you here, because a fix of this run is not finished.

Read `gsd-core/workflows/code-review-fix.md`. Do its steps `record_disposition` and `cleanup_iteration_backups` with this run. Show each line of `messages` of the finishing call. Do not run another step of that file.

The disposition ledger comes first, because the finishing call removes reports that the ledger reads. Then go back to the step that sent you here.
</step>

<step name="end_run">
Run this step last, also when the workflow itself stops. Do not run it after a failed call, and do not run it before `dispatch_fix`.

```bash
gsd_run run end --run {run}
```
</step>

</process>

<platform_notes>
Each shell block is one call. The verbs read and write the files, so the workflow needs no shell arrays and behaves the same in bash, zsh and Git Bash. On Windows, use Git Bash or WSL.
</platform_notes>

<success_criteria>
- [ ] Phase validated before config gate check
- [ ] Capability gate checked (`workflow.code_review` config key)
- [ ] The arguments read one time, by `run start`
- [ ] File scope and depth from `review.scope`
- [ ] Empty scope results in skip (no agent spawn)
- [ ] Agent spawned with explicit file list, depth, review_path, diff_base
- [ ] Agent failure handled without partial commits
- [ ] REVIEW.md committed by `review.accept` if created
- [ ] When --fix: dispatch_fix step continues the same run in code-review-fix.md
- [ ] Each end of the workflow runs `run end`, except a failed call
</success_criteria>
