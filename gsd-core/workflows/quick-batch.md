@~/.claude/gsd-core/references/response-language-directive.md
<purpose>
Batch several `/gsd:quick`-shaped tasks together (#3676, epic #3344, ADR-1239
"Quick-batch binding"). ONE coordinator (this workflow) owns every shared
write — `BATCH.json`, STATE.md, worktree create/merge/cleanup — and never
delegates them to a leaf. Leaves (planner/researcher/checker/executor/
verifier) return structured results only; they never invoke `/gsd:quick`,
never touch `BATCH.json`, and never write STATE.md/ROADMAP.md themselves
(single-writer invariant).

Dispatch decisions (effective concurrency, deterministic merge order, spawn
backpressure, failure/verification routing) are computed by the pure
`quick-batch-dispatch.cts` module (via the `quick-batch` CLI verbs) — this
workflow never re-derives that logic inline.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<available_agent_types>
Valid GSD subagent types (use exact names — do not fall back to 'general-purpose'):
- gsd-phase-researcher — Researches technical approaches for an item
- gsd-planner — Creates a plan for one item (`quick-batch` mode)
- gsd-plan-checker — Reviews one item's plan before execution
- gsd-executor — Executes one item's plan, commits, creates SUMMARY.md
- gsd-verifier — Verifies one item's goal achievement
</available_agent_types>

<process>
**How the calls work.** Each block holds one command. Write the value of each `{name}` into the command. A `{name}` is a field of a printed JSON answer. No block reads a shell variable that another block set. If an answer starts with `@file:`, it names a file that holds the JSON: read that file. If a call fails, print its message and stop. When the workflow stops for another reason, first run the `run end` call of `gsd-core/workflows/quick-batch/steps/completion.md`.

**Step 1: Start the run**

The `<arguments>` block of the command is raw task text that the user did not escape. Give it to the verb on standard input, through a quoted heredoc, so that the shell does not run or split it. Replace `{arguments}` with the exact contents of the block. Replace `{random}` in both places with 8 characters that you choose.

```bash
gsd_run run start quick-batch --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

This is the only parse of the arguments. A refused argument (`--discuss`, `--full`, `--jobs 0`, `--ws` without a name, `--resume` with `--file`, or a task list beside `--file` or `--resume`) stops here, before a record exists. Set `run` to the run id of the answer, for each call below. Keep `values` and `derived` from the answer. To continue a run that stopped, keep its run id and do not start a second run.

```bash
gsd_run query config-get response_language --default "" --raw --run {run}
```

**If `response_language` is set:** all user-facing questions/prompts/explanations MUST be presented in `{response_language}`. Technical terms, code, file paths, and subagent prompts stay in English.

```bash
gsd_run query init.quick-batch --run {run}
```

The call refuses a mode flag that differs from the modes that a resumed batch stores (#7200).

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

Parse the `init.quick-batch` answer for: `planner_model`, `executor_model`, `checker_model`, `verifier_model`, `researcher_model`, `quick_batches_dir`, `state_path`, `project_path`, `roadmap_exists`, `submodule_paths`, `modes`, `capacity`, `use_worktrees`, `runtime`.

Set `RUNTIME` to `runtime`.

<!-- #2517 model-omit-on-inherit -->

> **Model omission (#2517).** Every `Agent()` dispatch below (planner, researcher, plan-checker, executor, verifier) MUST omit the `model` parameter entirely when the value it would carry (`planner_model`, `checker_model`, `executor_model`, `verifier_model`, `researcher_model`) is `"inherit"` or empty. An empty value 404s on runtimes without native tier aliases — the default on non-Claude runtimes, where the installer writes `resolve_model_ids:"omit"`. Omitting it inherits the orchestrator's model. See @~/.claude/gsd-core/references/model-profile-resolution.md.

| Name in the steps | Value |
|---|---|
| `STATE_PATH`, `PROJECT_PATH` | `state_path`, `project_path` |
| `VALIDATE_MODE`, `RESEARCH_MODE` | true when `modes` holds `validate`, `research` |
| `SUBMODULE_PATHS` | `submodule_paths` (the executor's commit-time guard) |
| `JOBS` | `values.jobs`, or `auto` when it is null |
| `GSD_WS` | `derived.workstream_args` without its first space (`--ws <name>`), or empty |
| `capacity` in a call | the number `capacity.capacity` |

**If `roadmap_exists` is false:** Error — quick-batch requires an active project with ROADMAP.md. Run `/gsd:new-project` first.

`capacity.capacity` is the dispatch capacity of the runtime (#3676 design row 3-4). `--jobs auto`/omitted uses this value alone, and `--jobs N` is capped by it. The `quick-batch effective-concurrency` verb, called for each wave below, does the arithmetic.

If `use_worktrees` is not false, sweep orphaned worktrees before dispatching anything (mirrors `/gsd:quick`'s own startup sweep):

```bash
gsd_run query worktree.reap-orphans --run {run}
```

Display banner:
```
### GSD ► QUICK BATCH
◆ jobs={JOBS} validate={VALIDATE_MODE} research={RESEARCH_MODE}
```

---

**Step 2: Resume or create**

First, make sure that this host can dispatch at all, before an agent runs. This call writes no record, and Step 6 decides how the executors run.

```bash
gsd_run check dispatch-gate --host-only --single-agent --run {run}
```

**If `block` is true:** show each line of `messages` and `reason`, and stop.

If `values.resume` is not null: read and execute `gsd-core/workflows/quick-batch/steps/resume-mode.md`.
It loads the batch via `quick-batch resume` and refuses an unknown batch id or a diverged base revision.
It gives `batch_id` and the manifest for the steps below. Task-list
parsing and `quick-batch create` are skipped entirely.

Otherwise: read and execute `gsd-core/workflows/quick-batch/steps/batch-init.md`.
It creates the batch via `quick-batch create`, which gives the same `batch_id` and manifest.

Either path converges on the same post-condition — continue to Step 3.

Set `batch_id` to the id of the batch.
Set `item_count` to the number of entries in `manifest.items`.

---

<!-- gsd:section id="research-phase" when="flag:--research" -->
If `section_manifest` is `null` or `"research-phase"` is in its `included` list: read and execute `gsd-core/workflows/quick-batch/steps/research-phase.md`. Otherwise skip — do not read the file.
<!-- /gsd:section -->

---

**Step 4: Per-DAG-layer planning**

Read and execute `gsd-core/workflows/quick-batch/steps/planner-wave.md`. It
dispatches a planner per eligible item (one `Agent()` per message, full task
catalog in every prompt), persists parsed `depends_on`/`files_modified` via
`quick-batch update` after each layer. When `VALIDATE_MODE` is true, it runs the
per-item plan-checker loop (`gsd-core/workflows/quick-batch/steps/plan-checker-loop.md`)
before advancing to the next layer.

---

**Step 6: Worktree create + executor dispatch**

Read and execute `gsd-core/workflows/quick-batch/steps/worktree-dispatch.md`.
Worktree create/executor dispatch is serialized per item (one `git worktree
add` in flight at a time); already-created worktrees run concurrently up to
the effective MUTATING-wave concurrency.

---

**Step 7: Deterministic merge**

Read and execute `gsd-core/workflows/quick-batch/steps/merge-wave.md`. Merges
apply strictly in the wave's original dispatch order (`quick-batch
merge-eligible`), never completion order.

---

<!-- gsd:section id="verification-wave" when="flag:--validate" -->
If `section_manifest` is `null` or `"verification-wave"` is in its `included` list: read and execute `gsd-core/workflows/quick-batch/steps/verification-wave.md`. Otherwise skip — do not read the file.
<!-- /gsd:section -->

---

**Step 9: Completion**

Read and execute `gsd-core/workflows/quick-batch/steps/completion.md`. Calls
`completeQuickItem` (via `quick-batch complete`) only for a genuinely
complete item, updates STATE.md, prints the final batch report and ends the run.

</process>

<success_criteria>
- [ ] `--discuss`/`--full` rejected with a usage error before any dispatch
- [ ] A malformed `--jobs` value rejected before any dispatch
- [ ] `--resume <batch-id>` skips task-list parsing, dispatches only eligible items
- [ ] Task list parsed (inline or `--file`, ≥2 items) and batch created otherwise
- [ ] Planner dispatched per eligible item per DAG layer, full task catalog in prompt, `depends_on`/`files_modified` requested ALWAYS
- [ ] (--research) Researcher dispatched per item before planning
- [ ] (--validate) Plan-checker loop runs per item after planning (≤2 iterations)
- [ ] Worktree create/merge/cleanup serialized; concurrent leaves inside already-created worktrees
- [ ] `isolation == none` forces a mutating wave's concurrency to 1; a research-only wave is unaffected
- [ ] Merges apply in deterministic wave order, never completion order
- [ ] (--validate) Verifier dispatched per item post-merge; `human_needed` never completes the item, `gaps_found` fails it without rollback or retry
- [ ] A merge_failed/scope_violation item is marked failed with the worktree PRESERVED
- [ ] `completeQuickItem` called only for genuinely complete items; STATE.md updated; artifacts committed
</success_criteria>
