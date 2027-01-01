<purpose>
Execute small, ad-hoc tasks with GSD guarantees (atomic commits, STATE.md tracking). Quick mode spawns gsd-planner (quick mode) + gsd-executor(s), tracks tasks in `.planning/quick/`, and updates STATE.md's "Quick Tasks Completed" table.

With `--full` flag: enables the complete quality pipeline — discussion + research + plan-checking + verification. One flag for everything.

With `--validate` flag: enables plan-checking (max 2 iterations) and post-execution verification only. Use when you want quality guarantees without discussion or research.

With `--discuss` flag: lightweight discussion phase before planning. Surfaces assumptions, clarifies gray areas, captures decisions in CONTEXT.md so the planner treats them as locked.

With `--research` flag: spawns a focused research agent before planning. Investigates implementation approaches, library options, and pitfalls. Use when you're unsure how to approach a task.

Granular flags are composable: `--discuss --research --validate` gives the same result as `--full`.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
@~/.claude/gsd-core/references/run-context.md
</required_reading>

<available_agent_types>
Valid GSD subagent types (use exact names — do not fall back to 'general-purpose'):
- gsd-phase-researcher — Researches technical approaches for a phase
- gsd-planner — Creates detailed plans from phase scope
- gsd-plan-checker — Reviews plan quality before execution
- gsd-executor — Executes plan tasks, commits, creates SUMMARY.md
- gsd-verifier — Verifies phase completion, checks quality gates
- gsd-code-reviewer — Reviews source files for bugs, security issues, and code quality
</available_agent_types>

<process>
**Step 1: Start the run and get the task description**

Start the run as `run-context.md` says. The verb reads the flags, `resume <slug>` and the task text one time:

```bash
gsd_run run start quick --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

The answer holds `values.task`, `values.resume`, `values.discuss`, `values.research`, `values.validate`, `values.full`, `values.text` and `derived.workstream_args`.

```bash
gsd_run query config-get response_language --default "" --raw --run {run}
```

**If `response_language` is set:** All user-facing output of this workflow — narration between tool calls, status updates, progress notes, findings, questions, prompts, and explanations — MUST be presented in `{response_language}`. Technical terms, code, file paths, and subagent prompts stay in English — only user-facing output is translated.

**Text mode (`workflow.text_mode: true` in config or `--text` flag):** Set TEXT_MODE when `values.text` is true OR `text_mode` from init JSON is `true`. When TEXT_MODE is active, replace every `AskUserQuestion` call with a plain-text numbered list and ask the user to type their choice number. This is required for non-Claude runtimes (OpenAI Codex, Antigravity and so on) where `AskUserQuestion` is not available.

If `values.task` and `values.resume` are both `null`, ask the user:

```
AskUserQuestion(
  header: "Quick Task",
  question: "What do you want to do?",
  followUp: null
)
```

If the answer is empty, ask again: "Please provide a task description." Then store the answer:

```bash
gsd_run run set --run {run} --key task_text --stdin <<'GSD_TASK_{random}'
{task_answer}
GSD_TASK_{random}
```

**The task key.** A call takes the task description as `@run:{task_key}`. `{task_key}` is `resume` when `values.resume` is set, `task` when `values.task` is set, and `task_text` after you stored the answer.

---

**Step 2: Initialize**

Make sure that this host can dispatch at all, before an agent runs. This call writes no record, and Step 5.55 decides how the executor runs. Make it here when the run is new: `resumed` is false and `values.resume` is `null`. For each other run, make it after `init.quick`, and only when `resume_stage` is `execute`.

```bash
gsd_run check dispatch-gate --host-only --single-agent --run {run}
```

**If `block` is true:** show each line of `messages` and `reason`, run the last call of Step 8 and stop.

```bash
gsd_run query init.quick --run {run}
```

Parse the JSON for these keys:
- Models: `planner_model`, `executor_model`, `checker_model`, `verifier_model`, `reviewer_model`, `researcher_model`.
- Task: `quick_id`, `slug`, `description`, `date`, `timestamp`, `branch_name`, `modes`, `legacy`, `resume`, `resume_stage`.
- Paths: `quick_dir`, `task_dir`, `quick_dir_rel`, `state_path`, `project_path`, `submodule_paths`.
- Project: `commit_docs`, `use_worktrees`, `runtime`, `roadmap_exists`, `planning_exists`, `response_language`.

Load the agent skills, one call for each agent:

```bash
gsd_run query agent-skills gsd-planner --run {run}
```

```bash
gsd_run query agent-skills gsd-executor --run {run}
```

```bash
gsd_run query agent-skills gsd-plan-checker --run {run}
```

```bash
gsd_run query agent-skills gsd-verifier --run {run}
```

```bash
gsd_run query agent-skills gsd-phase-researcher --run {run}
```

The five answers are `AGENT_SKILLS_PLANNER`, `AGENT_SKILLS_EXECUTOR`, `AGENT_SKILLS_CHECKER`, `AGENT_SKILLS_VERIFIER` and `AGENT_SKILLS_RESEARCHER`.

**Names that the later steps use.** Each name stands for a value from above. A prompt template writes it as `${NAME}`, and you replace it before the dispatch.

| Name | Value |
|------|-------|
| `QUICK_DIR` | `task_dir` (absolute, because a spawned subagent can have another cwd, #2376) |
| `QUICK_DIR_REL` | `quick_dir_rel`, the form relative to the checkout |
| `STATE_PATH`, `PROJECT_PATH` | `state_path`, `project_path` |
| `DESCRIPTION` | `description`. It is user text: never write it into a shell call. |
| `TASK_TITLE` | the one-line title that Step 7c stored as `task_text`, else `DESCRIPTION` |
| `DISCUSS_MODE`, `RESEARCH_MODE`, `VALIDATE_MODE` | true when `modes` holds `discuss`, `research`, `validate` |
| `FULL_MODE` | true when `modes` holds all three |
| `SUBMODULE_PATHS` | the entries of `submodule_paths`, one per line |
| `GSD_WS` | `derived.workstream_args` without its first space (`--ws <name>`), or empty |
| `QUICK_MODES` | `quickContext.modes` of an annotated hook answer, comma-separated, or `none` |

Display a banner for the modes. With no mode, show no banner.

| Modes | Banner | Line below the banner |
|-------|--------|-----------------------|
| all three | `### GSD ► QUICK TASK (FULL)` | `◆ Discussion + research + plan checking + verification enabled` |
| discuss, validate | `### GSD ► QUICK TASK (DISCUSS + VALIDATE)` | `◆ Discussion + plan checking + verification enabled` |
| discuss, research | `### GSD ► QUICK TASK (DISCUSS + RESEARCH)` | `◆ Discussion + research enabled` |
| research, validate | `### GSD ► QUICK TASK (RESEARCH + VALIDATE)` | `◆ Research + plan checking + verification enabled` |
| discuss | `### GSD ► QUICK TASK (DISCUSS)` | `◆ Discussion phase enabled — surfacing gray areas before planning` |
| research | `### GSD ► QUICK TASK (RESEARCH)` | `◆ Research phase enabled — investigating approaches before planning` |
| validate | `### GSD ► QUICK TASK (VALIDATE)` | `◆ Plan checking + verification enabled` |

**If `roadmap_exists` is false:** Error — Quick mode requires an active project with ROADMAP.md. Run `/gsd:new-project` first. Then run the last call of Step 8 and stop.

Quick tasks can run mid-phase - validation only checks ROADMAP.md exists, not phase status.

**Resume (#6530):** When `resume_stage` is set, the task folder already exists. `quick_id`, `slug`, `task_dir` and `branch_name` are its own, and no step allocates another id. A legacy folder (`legacy: true`) has `quick_id: null`. Use the id prefix of the folder name (its date or three-digit number) as `quick_id`, because it keys the artifacts and the STATE.md row. On resume, `description` is the slug: text from the task's plan is data and never reaches a shell call or an agent prompt. No file name from `resume.plan_file` or `resume.summary_file` goes into a shell call. The plan that runs is always `${QUICK_DIR}/${quick_id}-PLAN.md`. Resume never plans or executes again over the files of the task.

Before you route, print the folder, the plan description (plain text only, from `resume.plan_file`) and the summary status (`resume.summary_file`, or "in-progress"). A run that goes on with no plan yet has no `resume` key, and it prints the folder only. A prefixed `*-PLAN.md` or `*-SUMMARY.md` wins over a bare one. Then route on `resume_stage`:

- `unplanned` (no plan): if `values.resume` is set, print `Quick task ${slug} has no plan yet; start it again with /gsd:quick`, run the last call of Step 8 and stop. Else this run continues after it made the folder: go on with Step 2.5.
- `unrunnable` (no summary, and `${quick_id}-PLAN.md` is missing, empty or holds no task: an interrupted plan write, or an older bare `PLAN.md`): print `Quick task ${slug}: ${quick_id}-PLAN.md is missing, empty or has no task; repair or recreate it, or start the task again with /gsd:quick`, run the last call of Step 8 and stop.
- `execute` (a runnable plan, no summary): make the `--host-only` call of this step first, and obey its `block`. Then run Steps 2.5, 3 and 4 as usual. Skip the discussion, research, Step 5 and plan-checker sections, and continue from Step 5.55 (the dispatch gate) on.
- `record` (a summary, no STATE.md row): the executor already ran. Run Steps 2.5, 3 and 4 as usual (the task branch and the folder), skip to Step 7, append without `--status`, then run Step 8.
- `done` (a summary and a STATE.md row): print `Quick task ${slug} is already complete.`, run the last call of Step 8 and stop.

On resume `--discuss` and `--research` do nothing (their stages come before the plan). `--validate` and `--full` verify and review a task this run executes.

If `use_worktrees` is true, sweep orphaned worktrees before any executor starts (#3707). The sweep reaps a locked worktree that has a dead lock owner and a branch merged into the default branch. The lock must be older than 5 minutes, with nothing to lose.

```bash
gsd_run query worktree.reap-orphans --run {run}
```

Worktree isolation with git submodules is unsafe **only when the quick task touches a submodule path**. Quick mode has no declared `files_modified` list, so the executor checks the staged paths against `submodule_paths` at each commit. If a staged path is inside a submodule, the executor stops. The user can then set `workflow.use_worktrees=false`.

---

**Step 2.5: Handle quick-task branching**

**If `branch_name` is null:** Skip and continue on the current branch.

**If `branch_name` is set:** Check out the quick-task branch before any planning commits.

```bash
gsd_run query git.work-branch "@run:branch_name" --run {run}
```

The verb reuses a local branch of that name, so resumed work is not rebased. A new branch starts from the default branch of `origin`, not from HEAD (#2916), and does not track it (#2498).

Show each entry of `warnings`:

| `code` | Meaning |
|--------|---------|
| `uncommitted_changes` | the changes of the working tree move onto the new branch |
| `fetch_failed_local_copy` | the fetch failed, so the local copy of `origin/{branch}` is the base |
| `default_ahead` | the local branch `{branch}` is `{count}` commits ahead of `origin`, and the new branch does not hold them (#2639) |

All quick-task commits for this run stay on that branch. User handles merge/rebase afterward.

---

**Step 3: Task directory**

`init.quick` made the task folder.

---

**Step 4: Create quick task directory**

**Task file (ADR-6178 D3):** core writes `${quick_id}-TASK.json` only when an annotated hook is scheduled (one whose `executionContexts` lists `"quick"`). The verb takes the task and its description from the run. A resumed run writes nothing.

```bash
gsd_run quick-tasks-task-json --run {run} --raw || { echo "ERROR: quick-tasks-task-json failed for {quick_id}; stopping before any annotated hook runs (ADR-6178 D3)." >&2; exit 1; }
```

If the answer holds `note`, show it to the user before continuing. If the call fails, show its message and stop.

Report to user:

```
Creating quick task ${quick_id}: ${DESCRIPTION}
Directory: ${QUICK_DIR}
```

---

**Step 4 ordering (#3894):** Run `gsd_run query config-get workflow.research_before_questions --raw --default false --run {run}` — the same check `/gsd:discuss-phase` and `/gsd:new-project` already make. When it prints `true`, execute the research-phase section BELOW BEFORE the discussion-phase section. Without research, a gray-area answer goes to `<quick_id>-CONTEXT.md` as a locked decision. Downstream agents are told not to revisit it. So the evidence must come first. When **`false`**, keep the written order (discussion, then research) — behavior unchanged.

<!-- gsd:section id="discussion-phase" when="flag:--discuss" -->
If `section_manifest` is `null` or `"discussion-phase"` is in its `included` list: read and execute `gsd-core/workflows/quick/steps/discussion-phase.md`. Otherwise skip — do not read the file.
<!-- /gsd:section -->

---

<!-- gsd:section id="research-phase" when="flag:--research" -->
If `section_manifest` is `null` or `"research-phase"` is in its `included` list: read and execute `gsd-core/workflows/quick/steps/research-phase.md`. Otherwise skip — do not read the file.
<!-- /gsd:section -->

---

**Step 5: Spawn planner (quick mode)**

**Annotated hooks (ADR-6178 D2):** hooks whose `executionContexts` lists `"quick"`. A resumed run skips them.
<!-- gsd:quick-cell host=quick point=plan:pre kinds=step,gate mode=always -->
<!-- gsd:quick-cell host=quick point=plan:pre kinds=contribution into=planner mode=always -->
```bash
gsd_run loop render-hooks plan:pre --context quick --run {run} --raw || { echo "ERROR: annotated plan:pre hooks cannot be given task {quick_id}; stop per Gate stop (ADR-6178 D3)." >&2; exit 1; }
```

The answer is `QUICK_PLAN_PRE_JSON`. A resumed run gets no active hook. If the answer holds `skipped`, tell the user that no annotated hook or gate runs here, and show the value. Read it per @~/.claude/gsd-core/references/loop-hook-dispatch.md "Quick tasks". In registry order, before the planner spawns, dispatch every `kind == "step"` hook and evaluate every `kind == "gate"` hook. Give a command step or query gate `--quick "${quick_id}" --quick-modes "${QUICK_MODES}"` in place of `--phase`. Give a skill, agent or agent-verdict gate the envelope's `quickContext`. A gate that stops the task, or a failed render above, follows **Gate stop (ADR-6178 D2):** in Step 6. Inject active entries with `kind == "contribution"` and `into == "planner"` into each Quick planner prompt below, behind one `<quick_context>` block holding `quickContext` as JSON.

**Capability gate:**
```bash
gsd_run loop render-hooks plan:pre --context quick-legacy --run {run} --raw
```

The answer is `PLAN_PRE_HOOKS_JSON`.

**Contribution dispatch (#3778):** read `PLAN_PRE_HOOKS_JSON.activeHooks` directly in context. In registry order, inject only active entries with `kind == "contribution"` and `into == "planner"` into each Quick planner prompt below, using `fragment.inline` verbatim plus resolved `configValues`. Do not paste `rendered`. Empty, inactive, incompatible, or non-planner entries inject nothing and do not error. Reuse this snapshot for revisions; do not render again.

**If `VALIDATE_MODE`:** Use `quick-full` mode with stricter constraints.

**If NOT `VALIDATE_MODE`:** Use standard `quick` mode.

Display: `◆ Spawning planner... (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)`

```
Agent(
  prompt="
<planning_context>

**Mode:** ${VALIDATE_MODE ? 'quick-full' : 'quick'}
**Directory:** ${QUICK_DIR}
**Description:** ${DESCRIPTION}
**Workstream option:** `GSD_WS="{GSD_WS}"`

<required_reading>
- ${STATE_PATH} (Project State)
- ./CLAUDE.md or ./.claude/CLAUDE.md (if exists — follow project-specific guidelines)
${DISCUSS_MODE ? '- ' + QUICK_DIR + '/' + quick_id + '-CONTEXT.md (User decisions — locked, do not revisit)' : ''}
${RESEARCH_MODE ? '- ' + QUICK_DIR + '/' + quick_id + '-RESEARCH.md (Research findings — use to inform implementation choices)' : ''}
</required_reading>

${AGENT_SKILLS_PLANNER}

**Project skills:** Check .claude/skills/ or .agents/skills/ if either exists — frontmatter first, full file if description fits or is missing; plans apply them

{For each active entry in `PLAN_PRE_HOOKS_JSON` where `kind == "contribution"` and `into == "planner"` (in array order): inject the entry's `fragment.inline` verbatim here, plus its resolved `configValues` when the entry carries them. If no active planner contributions exist, omit this block entirely.}

{If `QUICK_PLAN_PRE_JSON` has an active entry where `kind == "contribution"` and `into == "planner"`: emit one `<quick_context>` block holding its `quickContext` as JSON, then, for each active entry in `QUICK_PLAN_PRE_JSON` where `kind == "contribution"` and `into == "planner"` (in array order), the entry's `fragment.inline` verbatim plus its resolved `configValues`. Otherwise omit this block entirely.}

</planning_context>

<constraints>
- Create a SINGLE plan with 1-3 focused tasks
- Quick tasks should be atomic and self-contained
- PATH FORM (#4767): every path in the plan BODY — `files`, `verify`, `<automated>`, task actions — is repo-root-relative, and every `<automated>` command assumes cwd at the checkout root. Only the `<required_reading>` inputs above are absolute (#2376). An absolute path copied from this context into `<automated>` pins the command to THIS checkout; a worktree-isolated executor then runs it against the main tree and it passes on unchanged code.
- MUTABLE-SCOPE AUTHORITY (#3786): when concrete edit or verification scope depends on mutable external state (a merge index, PR/base diffs, the working tree), authorize scope ONLY from a live observation made at planning time — for conflict resolution that is the fresh merge index via `git diff --name-only --diff-filter=U` — or keep `files`/`verify` CONDITIONAL on that observation. Historical STATE.md entries, recovery notes, and cached PR/base diff paths may guide investigation only; they are never edit or verification authority, and a plan must not enumerate them as authorized files "pending replacement".
${RESEARCH_MODE ? '- Research findings are available — use them to inform library/pattern choices' : '- No research phase'}
${VALIDATE_MODE ? '- Target ~40% context usage (structured for verification)' : '- Target ~30% context usage (simple, focused)'}
${VALIDATE_MODE ? '- MUST generate `must_haves` in plan frontmatter (truths, artifacts, key_links)' : ''}
${VALIDATE_MODE ? '- Each task MUST have `files`, `action`, `verify`, `done` fields' : ''}
</constraints>

<output>
Write plan to: ${QUICK_DIR}/${quick_id}-PLAN.md
Return: ## PLANNING COMPLETE with plan path
</output>
",
  subagent_type="gsd-planner",
  model="{planner_model}",
  description="Quick plan: ${DESCRIPTION}"
)
```

> **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available.

After planner returns:
1. Verify plan exists at `${QUICK_DIR}/${quick_id}-PLAN.md`
2. Extract plan count (typically 1 for quick tasks)
3. Report: "Plan created: ${QUICK_DIR}/${quick_id}-PLAN.md"

If plan not found, error: "Planner failed to create ${quick_id}-PLAN.md"

---

<!-- gsd:section id="plan-checker-loop" when="flag:--validate" -->
If `section_manifest` is `null` or `"plan-checker-loop"` is in its `included` list: read and execute `gsd-core/workflows/quick/steps/plan-checker-loop.md`. Otherwise skip — do not read the file.
<!-- /gsd:section -->

---

**Step 5.55: Dispatch gate**

One call decides how the executor runs, and writes the record that the isolation guards read (#2584, #2652, #3045):

```bash
gsd_run check dispatch-gate --phase "quick-{quick_id}" --single-agent --run {run} --commit-paths "@run:task_dir/{quick_id}-PLAN.md" "@run:task_dir/{quick_id}-CONTEXT.md" "@run:task_dir/{quick_id}-RESEARCH.md"
```

It reads `workflow.use_worktrees`, the isolation that the runtime declares, a degrade that an earlier step holds, and the worktree fork base (#1941). A commit of the listed files that would move HEAD past the fork base also makes the run sequential (#6687). `--single-agent` makes an `orchestrator-worktree` host run sequentially, because this site uses the host subagent tool. `--phase` keys the record to this run (#6596), and the executor prompt opens with the matching marker.

Show each line of `messages`. **If `block` is true:** show `reason`, run the last call of Step 8 and stop.

Keep `isolation`, `use_worktrees` and `harness_flag` for Steps 5.6 and 6. `isolation`, not `runtime`, controls every worktree decision below. These values replace the `use_worktrees` of Step 2.

---

<!-- gsd:section id="worktree-pre-dispatch-commit" when="state:worktrees-enabled" -->
If `section_manifest` is `null` or `"worktree-pre-dispatch-commit"` is in its `included` list: read and execute `gsd-core/workflows/quick/steps/worktree-pre-dispatch-commit.md`. Otherwise skip — do not read the file.
<!-- /gsd:section -->

---

**Step 6: Spawn executor**

**Sequential-dispatch check (#6594):** when `isolation` is `none`,
read and execute the "Sequential-dispatch check" section of
`gsd-core/workflows/execute-phase/steps/sequential-root-pin.md` before the `Agent()` call below.
On `PROTECTED_SEQUENTIAL_DISPATCH`, ask its one question (plain-text list under TEXT_MODE) and
do not dispatch until the check passes.

**Base of the worktree.** `EXPECTED_BASE` is `plan_commit` from Step 5.6 (HEAD just before the dispatch). `QUICK_PLAN_PARENT` is `plan_parent`. `plan_in_commit` is the answer of Step 5.6 too.

**Worktree manifest.** When `isolation` is `harness-worktree`, write the file `${QUICK_DIR}/${quick_id}-worktrees.json` with your file tool. Its content is `{"worktrees":[]}`. A call names it as `@run:task_dir/{quick_id}-worktrees.json`.

**End words.** In the `Agent()` call below, replace each `{random}` with 8 characters that you choose, so that no path can end a heredoc.

**Harness flag.** In the `Agent()` call below, replace `{harnessFlag}` with `harness_flag` and a comma when `isolation` is `harness-worktree`, else with nothing.

Spawn gsd-executor with plan reference:

```
Agent(
  prompt="
[gsd:dispatch phase="quick-${quick_id}"]
Execute quick task ${quick_id}.
<workstream>GSD_WS="{GSD_WS}"</workstream>
${resume_stage === 'execute' ? 'This run resumes the task: a plan task that a commit on this branch already implements (its message names ' + quick_id + ' and that task; another task can share the id) is done; check it, do not redo it.' : ''}

${isolation === "harness-worktree" ? `
<worktree_branch_check>
ORCHESTRATOR build-time embed (NOT a sub-agent runtime step): before this dispatch, read \`gsd-core/references/worktree-branch-check.md\`, substitute \`{EXPECTED_BASE}\` with \`{plan_commit}\`, substitute \`{EXPECTED_BASE_ALTERNATE}\` with \`{plan_parent}\` when it differs from \`{plan_commit}\` (otherwise empty), and replace this note with that fragment's \`<worktree_branch_check>\` block so the dispatched prompt carries the runnable guard verbatim — do not pass this instruction through in its place.
</worktree_branch_check>

${plan_in_commit ? `
FIRST ACTION after the worktree branch check: ensure the quick PLAN.md exists at a worktree-rooted relative path before any Read/Edit/Write path can be primed. If \`${QUICK_DIR_REL}/${quick_id}-PLAN.md\` is absent, materialize it from the shared git object store:

\`\`\`bash
QUICK_PLAN_COMMIT="{plan_commit}"
IFS= read -r QUICK_PLAN_PATH <<'GSD_PATH_{random}'
${QUICK_DIR_REL}/${quick_id}-PLAN.md
GSD_PATH_{random}
if [ ! -f "$QUICK_PLAN_PATH" ]; then
  mkdir -p "$(dirname "$QUICK_PLAN_PATH")"
  git show "${QUICK_PLAN_COMMIT}:${QUICK_PLAN_PATH}" > "$QUICK_PLAN_PATH" || {
    echo "FATAL: unable to materialize quick plan from ${QUICK_PLAN_COMMIT}:${QUICK_PLAN_PATH}; refusing to continue." >&2
    exit 42
  }
fi
${DISCUSS_MODE ? `IFS= read -r QUICK_CONTEXT_PATH <<'GSD_PATH_{random}'
${QUICK_DIR_REL}/${quick_id}-CONTEXT.md
GSD_PATH_{random}
if [ ! -f "$QUICK_CONTEXT_PATH" ] && git cat-file -e "${QUICK_PLAN_COMMIT}:$QUICK_CONTEXT_PATH" 2>/dev/null; then
  mkdir -p "$(dirname "$QUICK_CONTEXT_PATH")"
  git show "${QUICK_PLAN_COMMIT}:$QUICK_CONTEXT_PATH" > "$QUICK_CONTEXT_PATH" || {
    echo "FATAL: unable to materialize quick context from ${QUICK_PLAN_COMMIT}:$QUICK_CONTEXT_PATH; refusing to continue." >&2
    exit 42
  }
fi
` : ''}${RESEARCH_MODE ? `IFS= read -r QUICK_RESEARCH_PATH <<'GSD_PATH_{random}'
${QUICK_DIR_REL}/${quick_id}-RESEARCH.md
GSD_PATH_{random}
if [ ! -f "$QUICK_RESEARCH_PATH" ] && git cat-file -e "${QUICK_PLAN_COMMIT}:$QUICK_RESEARCH_PATH" 2>/dev/null; then
  mkdir -p "$(dirname "$QUICK_RESEARCH_PATH")"
  git show "${QUICK_PLAN_COMMIT}:$QUICK_RESEARCH_PATH" > "$QUICK_RESEARCH_PATH" || {
    echo "FATAL: unable to materialize quick research from ${QUICK_PLAN_COMMIT}:$QUICK_RESEARCH_PATH; refusing to continue." >&2
    exit 42
  }
fi
` : ''}\`\`\`
` : 'No commit holds the plan, so this worktree does not have it. Read the plan and its companion files at the absolute paths in <required_reading>. Write nothing to those paths.'}
` : `
<sequential_execution>
You are running as a SEQUENTIAL executor agent on the main working tree (set SEQUENTIAL=true in your Step 0 commit guard; a linked worktree on the configured branch is allowed, #4799).
</sequential_execution>
`}

<required_reading>
- ${QUICK_DIR}/${quick_id}-PLAN.md (Plan)
${DISCUSS_MODE ? '- ' + QUICK_DIR + '/' + quick_id + '-CONTEXT.md (User decisions — locked, do not revisit)' : ''}
${RESEARCH_MODE ? '- ' + QUICK_DIR + '/' + quick_id + '-RESEARCH.md (Research findings — use to inform implementation choices)' : ''}
- ./CLAUDE.md or ./.claude/CLAUDE.md (Project instructions, if exists)
- .claude/skills/ or .agents/skills/ (Project skills, if either exists — read SKILL.md frontmatter; full file only if description fits or is missing; follow its rules)
</required_reading>

${AGENT_SKILLS_EXECUTOR}

<submodule_commit_guard>
SUBMODULE_PATHS for this project: ${SUBMODULE_PATHS}

If SUBMODULE_PATHS is non-empty, you MUST run this fail-loud guard immediately
before EVERY git commit you create during this quick task (after \`git add\`,
before \`git commit\`). Quick mode does not have a pre-declared files_modified
list, so the guard runs at commit time:

\`\`\`bash
SUBMODULE_PATHS=\"${SUBMODULE_PATHS}\"
printf '%s\n' \"\$SUBMODULE_PATHS\" | while IFS= read -r sm; do
  sm=\"\${sm#./}\"
  sm=\"\${sm%/}\"
  [ -z \"\$sm\" ] && continue
  hit=\$(git --no-literal-pathspecs -c diff.relative=false diff --cached --name-only --ignore-submodules=none -- \":(top,literal)\$sm\") || { echo \"ABORT: git could not list the staged files.\" >&2; exit 1; }
  [ -z \"\$hit\" ] || { echo \"ABORT: staged path \$hit falls inside submodule \$sm — worktree-isolated commits cannot safely span submodule boundaries. Re-run with workflow.use_worktrees=false.\" >&2; exit 1; }
done || exit 1
\`\`\`

If the guard aborts, do NOT attempt the commit, do NOT remove the staged files,
and do NOT continue subsequent tasks. Surface the abort message in your
SUMMARY.md and stop — the user must rerun with worktrees disabled.
</submodule_commit_guard>

<constraints>
- Execute all tasks in the plan
- Commit each task atomically (code changes only)
- Every commit subject names this task as `<type>(quick-${quick_id}): <description>`: put `quick-${quick_id}` where your commit format puts `{phase}-{plan}`
- Run the <submodule_commit_guard> bash block before every \`git commit\` if SUBMODULE_PATHS is non-empty
- Create summary at: ${isolation === "harness-worktree" ? QUICK_DIR_REL : QUICK_DIR}/${quick_id}-SUMMARY.md with `status: complete` in SUMMARY frontmatter (required so the audit-open milestone-close scanner recognises the task as done, not [unknown])
- Do NOT commit docs artifacts (SUMMARY.md, STATE.md, PLAN.md) — the orchestrator handles the docs commit in Step 8
- If a Write/Edit is denied by gsd-worktree-path-guard, stop and report the denial in your final message — do not work around it by copying or moving the file with Bash (cp, mv, redirects)
- Do NOT update ROADMAP.md (quick tasks are separate from planned phases)
</constraints>
",
  subagent_type="gsd-executor",
  model="{executor_model}",
  {harnessFlag}
  description="Execute: ${DESCRIPTION}"
)
```

> **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available.

If the executor ran isolated (`isolation` was `harness-worktree` at dispatch), add its returned `{agent_id, worktree_path, branch, expected_base, allowed_bases}` metadata to the manifest before cleanup. Set `expected_base` to `plan_commit` and `allowed_bases` to `plan_commit` and `plan_parent`, with duplicates and empty values removed. If any required field is unavailable, stop and ask for recovery. Do not discover global worktrees.

After executor returns:
1. **Worktree cleanup:** If the executor ran isolated, merge the worktree branch back and clean up with the bounded helper. The helper checks the branch, the expected base, the deletions, the merge and the worktree removal before it deletes the branch. It stops on a missing manifest, and it never discovers worktrees (#3384, #3174). If it blocks, fix the manifest entry it names and run the call again.
   ```bash
   gsd_run query worktree.cleanup-wave --manifest "@run:task_dir/{quick_id}-worktrees.json" --run {run}
   ```
   After a successful cleanup, remove the manifest:
   ```bash
   TASK_DIR=$(gsd_run run get task_dir --run {run} --raw) || exit
   rm -f -- "$TASK_DIR/{quick_id}-worktrees.json"
   ```
   If `isolation` was not `harness-worktree` at dispatch (also after a degrade of the gate), skip this step.

   > **ISOLATED-RUN RECOVERY — FAIL SAFE (#1292):** When an isolated (worktree) run is *rejected* — the user declines to merge it, the orchestrator surfaces recovery guidance for a blocked/halted plan, or the run over-reached the requested scope — the worktree-isolation contract MUST hold through recovery. Do **NOT** propose continuing on `main`/the primary checkout as the default or recommended recovery path. Default to a **safe halt** and offer: (a) re-attempt in a **fresh, narrowly-scoped worktree**, or (b) inspect or discard the rejected worktree without merging. Any path that edits the primary checkout requires an **explicit, clearly-labeled confirmation** from the user first — editing `main` directly is never the proposed or default option for a run the user configured to be isolated.

2. Verify summary exists at `${QUICK_DIR}/${quick_id}-SUMMARY.md`
3. Extract commit hash from executor output
4. Report completion status

**Known Claude Code bug (classifyHandoffIfNeeded):** If executor reports "failed" with error `classifyHandoffIfNeeded is not defined`, this is a Claude Code runtime bug — not a real failure. Check if summary file exists and git log shows commits. If so, treat as successful.

If summary not found, error: "Executor failed to create ${quick_id}-SUMMARY.md"

Note: For quick tasks producing multiple plans (rare), spawn executors in parallel waves per execute-phase patterns.

**Annotated `execute:post` (ADR-6178 D2):** runs after every successful executor run, whatever the flags. Success means that the executor returned success, the summary exists and, when the run was isolated, item 1's merge-back succeeded. When the executor or the merge-back failed, dispatch nothing. Skipped on a resumed run.
<!-- gsd:quick-cell host=quick point=execute:post kinds=step,gate mode=always -->
```bash
gsd_run loop render-hooks execute:post --context quick --run {run} --raw || { echo "ERROR: annotated execute:post hooks cannot be given task {quick_id}; stop per Gate stop (ADR-6178 D3)." >&2; exit 1; }
```

The answer is `QUICK_EXECUTE_POST_JSON`. If the answer holds `skipped`, tell the user that no annotated hook or gate runs here, and show the value. In registry order, dispatch every `kind == "step"` hook and evaluate every `kind == "gate"` hook from `QUICK_EXECUTE_POST_JSON` per @~/.claude/gsd-core/references/loop-hook-dispatch.md "Quick tasks". Give a command step or query gate `--quick "${quick_id}" --quick-modes "${QUICK_MODES}"` in place of `--phase`. Give a skill, agent or agent-verdict gate the envelope's `quickContext`. A gate that stops the task, or a failed render above, follows **Gate stop (ADR-6178 D2):** below.

**Gate stop (ADR-6178 D2):** A failing `blocking: true` gate stops the task where it is, at `plan:pre` or here. So does a gate erroring under `onError: halt` or a failed annotated render (no single task directory, D3). Nothing is reverted. Print a stop report that names the gate and its message (or the render error), `${QUICK_DIR}` and the commits left behind (`check evaluation-scope --quick "{quick_id}" --run {run}`). The report also says the task was not recorded in STATE.md. It does not offer `/gsd:quick resume <slug>` or `--run {run}`: a resumed run would skip the gate. Then end the run with the last call of Step 8, because this run does not reach Step 8. Skip every later step: after a stop at `plan:pre`, the rest of Step 5 and Step 6 too.

---

**Step 6.25: Code review (auto)**

Skip this step entirely if `FULL_MODE` is false.

**Capability gate:**
```bash
gsd_run loop render-hooks execute:post --context quick-legacy --run {run} --raw
```

The answer is `EXECUTE_POST_HOOKS_JSON`.

**Generic step dispatch (#3606):** dispatch every `kind == "step"` hook from `EXECUTE_POST_HOOKS_JSON` per @~/.claude/gsd-core/references/loop-hook-dispatch.md (skip silently when none); each step is advisory and best-effort. The code-review specialization below is one such hook, not a replacement for the generic dispatch.

Resolve active step hooks from `EXECUTE_POST_HOOKS_JSON` where `kind == "step"` and `ref.skill == "code-review"`.

If no active code-review step hook exists, skip with message "Code review skipped (code-review capability inactive)" — after dispatching any other active step hooks above — and proceed.

**Scope files from executor's commits:**

The evaluation-scope resolver (ADR-5057 §4) gives the union of the files of the commits that name the quick id, on this branch only. Planning files and lockfiles are left out. A `base..tip` range (#4466) would also take unrelated commits of the same window (#5164).

```bash
gsd_run check evaluation-scope --quick "{quick_id}" --include-files --raw --run {run}
```

Exit 69 is the answer `status: unresolvable`: the resolver could not look, and its JSON holds the reason. It is not a failed call. Any other non-zero exit means the resolver did not run: stop this step.

`CHANGED_FILES` is `files` of the answer. If it is empty, say "Quick-task review scope is empty (`status`: `reason`)." and skip with "No source files changed — skipping code review."

**Invoke review:**
```
Agent(
  prompt="Review these files for bugs, security issues, and code quality.
  Files: ${CHANGED_FILES}
  Output: ${QUICK_DIR}/${quick_id}-REVIEW.md
  Depth: quick
  <workstream>GSD_WS=\"{GSD_WS}\"</workstream>",
  subagent_type="gsd-code-reviewer",
  model="{reviewer_model}"
)
```

> **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available.

If review produces findings, display advisory message. **Error handling:** Failures are non-blocking — catch and proceed.

---

<!-- gsd:section id="quick-verification" when="flag:--validate" -->
If `section_manifest` is `null` or `"quick-verification"` is in its `included` list: read and execute `gsd-core/workflows/quick/steps/quick-verification.md`. Otherwise skip — do not read the file.
<!-- /gsd:section -->

---

**Step 7: Update STATE.md**

Update STATE.md with quick task completion record. A resumed run gets here only after Steps 2.5, 3 and 4 (#6530). So the row and the Step 8 commit land on the task branch.

**7a. Check if "Quick Tasks Completed" section exists:**

Read STATE.md and check for `### Quick Tasks Completed` section.

**7b. If section doesn't exist, create it:**

Insert after `### Blockers/Concerns` section:

**If `VALIDATE_MODE`:**
```markdown
### Quick Tasks Completed

| # | Description | Date | Commit | Status | Directory |
|---|-------------|------|--------|--------|-----------|
```

**If NOT `VALIDATE_MODE`:**
```markdown
### Quick Tasks Completed

| # | Description | Date | Commit | Directory |
|---|-------------|------|--------|-----------|
```

If the table exists in an old column format, this call moves it to the current columns. It keeps the other columns in Description, and it does nothing on a current or absent table (#3730).

```bash
gsd_run quick-tasks-migrate --run {run}
```

**7c. Append new row to table:**

The verb writes the row and escapes it, so a `|` in the description cannot break the table (#4906, #4736). Do NOT use the Edit tool to write this row.

STATE.md is a digest: the row names the task, and the task's SUMMARY.md holds the detail (#5830). If the description is longer than 240 characters or one line, first store a one-line title with the `task_text` call of Step 1. Then use `task_text` as `{task_key}`. A task whose row exists gets no second one (#6530): the verb reports `skipped: true`.

```bash
gsd_run quick-tasks-append --quick-id "{quick_id}" --slug "{slug}" --task "@run:{task_key}" {status_option} {branch_option} --run {run}
```

`{status_option}` is `--status "{verification_status}"` when `VALIDATE_MODE` is true or the table has a Status column, else empty. `{verification_status}` is the string that Step 6.5 stored.
`{branch_option}` is `--require-branch "@run:branch_name"` when `branch_name` is set, else empty. On another branch the verb writes nothing and reports `wrong_branch`: run Step 2.5 and call again.

The verb takes the date and the commit from the current day and HEAD.

**7d. Update "Last activity" line:**

Use `date` from init:
```
Last activity: ${date} - Completed quick task ${quick_id}: ${TASK_TITLE}
```

Use the Edit tool for 7a, 7b and 7d only.

---

**Step 8: Final commit and completion**

Stage and commit quick task artifacts. This step MUST always run — even if the executor already committed some files (for example when running without worktree isolation). The `gsd_run query commit` command handles already-committed files gracefully, and it stages no `.planning/` file when `commit_docs` is false (#1783).

The file list is the PLAN, the SUMMARY and `state_path`. Replace `{other_files}` with those of these files that exist, or with nothing. Write each one in double quotes as `@run:task_dir/<file name>`:
- `${QUICK_DIR}/${quick_id}-CONTEXT.md` (when `DISCUSS_MODE`)
- `${QUICK_DIR}/${quick_id}-RESEARCH.md` (when `RESEARCH_MODE`)
- `${QUICK_DIR}/${quick_id}-VERIFICATION.md` (when `VALIDATE_MODE`)
- `${QUICK_DIR}/${quick_id}-deferred-items.md`
- `${QUICK_DIR}/${quick_id}-TASK.json`, and `${QUICK_DIR}/${quick_id}-DESCRIPTION.md` if that exists (ADR-6178 D3)

```bash
gsd_run query commit "docs(quick-{quick_id}): @run:{task_key}" --run {run} --files "@run:task_dir/{quick_id}-PLAN.md" "@run:task_dir/{quick_id}-SUMMARY.md" "@run:state_path" {other_files}
```

The `hash` of the answer is `commit_hash`. When `hash` is null, `commit_hash` is the `commit` of the Step 7c answer. With `reason` `skipped_no_git_in_project_folder`, tell the user that the records stay uncommitted.

Display completion output:

**If `VALIDATE_MODE`:**
```
---

GSD > QUICK TASK COMPLETE (VALIDATED)

Quick Task ${quick_id}: ${DESCRIPTION}

${RESEARCH_MODE ? 'Research: ' + QUICK_DIR + '/' + quick_id + '-RESEARCH.md' : ''}
Summary: ${QUICK_DIR}/${quick_id}-SUMMARY.md
Verification: ${QUICK_DIR}/${quick_id}-VERIFICATION.md (${VERIFICATION_STATUS})
Commit: ${commit_hash}

---

Ready for next task: /gsd:quick{workstream_args}
```

**If NOT `VALIDATE_MODE`:**
```
---

GSD > QUICK TASK COMPLETE

Quick Task ${quick_id}: ${DESCRIPTION}

${RESEARCH_MODE ? 'Research: ' + QUICK_DIR + '/' + quick_id + '-RESEARCH.md' : ''}
Summary: ${QUICK_DIR}/${quick_id}-SUMMARY.md
Commit: ${commit_hash}

---

Ready for next task: /gsd:quick{workstream_args}
```

End the run:

```bash
gsd_run run end --run {run}
```

</process>

<success_criteria>
- [ ] ROADMAP.md validation passes
- [ ] User provides task description
- [ ] `--full`, `--validate`, `--discuss`, and `--research` flags read by `run start`
- [ ] `--full` sets all three modes
- [ ] Slug generated (lowercase, hyphens, max 40 chars)
- [ ] Quick ID generated (YYMMDD-xxx format, 2s Base36 precision)
- [ ] Directory created at `.planning/quick/YYMMDD-xxx-slug/`
- [ ] (--discuss) Gray areas identified and presented, decisions captured in `${quick_id}-CONTEXT.md`
- [ ] (--research) Research agent spawned, `${quick_id}-RESEARCH.md` created
- [ ] `${quick_id}-PLAN.md` created by planner (honors CONTEXT.md decisions when --discuss, uses RESEARCH.md findings when --research)
- [ ] (--validate) Plan checker validates plan, revision loop capped at 2
- [ ] `${quick_id}-SUMMARY.md` created by executor
- [ ] (--validate) `${quick_id}-VERIFICATION.md` created by verifier
- [ ] STATE.md updated with quick task row (Status column when --validate)
- [ ] Artifacts committed
</success_criteria>
