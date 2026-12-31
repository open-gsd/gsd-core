**Step 6: Worktree create + executor dispatch**

From the caller: `run`, `item_count`, `batch_id`, `capacity`, `quick_batches_dir`, `quick_dir_rel`, `project_root`, `RUNTIME`. The manifest also comes from the caller.

This is the batch's MUTATING wave — worktree create/executor dispatch/merge
are the operations `isolation == "none"` caps to concurrency 1 (row 6),
unlike planning/research above.

**Dispatch gate.** Before the first executor, one call decides the isolation
and writes the record that the isolation guard hooks read:

```bash
gsd_run check dispatch-gate --single-agent --run {run}
```

The answer gives `isolation`, `harness_flag`, `use_worktrees`, `block` and
`messages`. It holds the project opt-out, a held degrade and a host without an
isolation primitive. It also holds a worktree fork base that diverged from HEAD (row 38,
#1941). In that case the batch runs sequentially. `--single-agent` also makes an
`orchestrator-worktree` host run sequentially, because this site uses the host subagent tool. See
@~/.claude/gsd-core/references/dispatch-isolation-gate.md. Show each message to
the user. If `block` is true, do not dispatch: print the messages and stop.
`ISOLATION` is `isolation`. `{harnessFlag}` in the `Agent()` call below is
`harness_flag` with a comma after it when `ISOLATION` is `harness-worktree`,
else empty.

**Effective concurrency for this MUTATING wave** (`--mutating` forces
`isolation == none` to 1 regardless of `--jobs`/capacity — row 6):
```bash
gsd_run quick-batch effective-concurrency --run {run} --task-count {item_count} --capacity {capacity} --isolation "{isolation}" --mutating
```

`concurrency` of the answer is `EXEC_CONCURRENCY`.

**Dispatch rounds.** Repeat until no item is eligible-and-not-yet-dispatched
(bounded by `item_count` rounds):

1. Re-derive eligibility (also reconciles crash-window/blocked-propagation —
   safe to call repeatedly, idempotent when nothing changed):
   ```bash
   gsd_run quick-batch resume --run {run}
   ```
   Read `eligible` (quick ids ready to execute — every dependency already
   `complete`) and take the manifest from its `manifest`.

   **Crash-window guard (mirrors `planner-wave.md`'s PLAN.md-existence
   check one layer earlier — #3677):** `quick-batch resume`'s `eligible` is
   purely status/dependency-derived; it does NOT know an item already
   finished executing. The coordinator can crash after this step returns and before
   Step 7 merges (the executor committed and wrote `SUMMARY.md`). Such a crash leaves
   `BATCH.json` at `pending` with no STATE.md row yet (that row is written
   only in Step 9) — so on `--resume`, such an item still comes back
   `eligible` here. Before computing `spawn-plan`, determine which eligible
   items already have `{item_dir}/{quick_id}-SUMMARY.md` on disk (`item_dir`
   from `quick-batch item`, as every other step).
   Then let the PURE `quick-batch filter-executed` verb
   (`filterAlreadyExecuted`, `src/quick-batch-dispatch.cts`) decide which
   ids are actually safe to spawn — never re-derive that split inline.
   `{eligible_ids_json}` is `eligible` and `{executed_ids_json}` is the ids that have a SUMMARY.md, each a JSON array of quick ids:
   ```bash
   gsd_run quick-batch filter-executed --eligible '{eligible_ids_json}' --executed '{executed_ids_json}' --run {run}
   ```
   Read `spawnEligible` (safe to spawn this round) and `alreadyExecuted`
   (diagnostic only — report these as "already executed, routing to merge"
   rather than dispatching them). Use `spawnEligible` as the eligible ids for backpressure below.

   NEVER re-dispatch it into a second worktree for any id `filter-executed`
   returns in `alreadyExecuted`. It is not lost: Step 7's own mergeable-wave
   criterion
   (`gsd-core/workflows/quick-batch/steps/merge-wave.md` Step 1) already
   picks up any `pending` item with an on-disk `SUMMARY.md` that isn't yet
   merged, independent of this eligible/spawn list — dropping it here only
   prevents the duplicate dispatch, it does not remove it from the batch.

2. **Backpressure.** Not every eligible item necessarily spawns this round —
   cap fan-out at `EXEC_CONCURRENCY` minus current in-flight count (row
   27/39). `{in_flight}` is the number of executors still running:
   ```bash
   gsd_run quick-batch spawn-plan --eligible '{eligible_ids_json}' --capacity {concurrency} --in-flight {in_flight} --run {run}
   ```
   Read `spawn` (dispatch these now) and `pending` (leave `pending` in
   `BATCH.json` — already the case, no write needed. NEVER mark these
   `failed`, NEVER increase fan-out to compensate).

3. **Create worktrees + dispatch executors, ONE AT A TIME per `spawn` item**
   (`git worktree add` races on `.git/config.lock` — never simultaneous,
   `execute-phase.md`'s own discipline):

   Before the first round only (skip when `isolation == "none"`), write the
   batch's worktree manifest with your file tool: the file
   `{quick_batches_dir}/{batch_id}/worktrees.json` with the content `{"worktrees":[]}`.

   For each item in `spawn`, in order, get its folder and description:

   ```bash
   gsd_run quick-batch item --run {run} --quick-id {quick_id}
   ```

   `item_dir` of the answer is `ITEM_DIR`.

   **`isolation == "harness-worktree"`:** one `Agent()` per message,
   `run_in_background: true`. Same prompt shape as `/gsd:quick`'s own
   executor dispatch (Step 6 of `quick.md`) — required_reading, agent skills,
   `<submodule_commit_guard>` using this project's `SUBMODULE_PATHS`
   (identical block, verbatim) — with these differences:
   ```
   Agent(
     prompt="
   Execute quick-batch item ${quick_id}.
   <workstream>GSD_WS="{GSD_WS}"</workstream>

   <required_reading>
   - ${ITEM_DIR}/${quick_id}-PLAN.md (Plan)
   - ./CLAUDE.md or ./.claude/CLAUDE.md (if exists)
   </required_reading>

   ${AGENT_SKILLS_EXECUTOR}

   <submodule_commit_guard>
   (same SUBMODULE_PATHS fail-loud guard as /gsd:quick — see gsd-core/workflows/quick.md Step 6)
   </submodule_commit_guard>

   <constraints>
   - Execute all tasks in the plan; commit each task atomically
   - Create summary at: ${ITEM_DIR}/${quick_id}-SUMMARY.md with `status: complete` in frontmatter
   - NEVER invoke /gsd:quick or any other GSD command — you are a leaf, not a coordinator
   - NEVER write .planning/quick-batches/${batch_id}/BATCH.json
   - Do NOT update STATE.md or ROADMAP.md — the orchestrator owns those writes after every item in this dispatch round completes (ADR-1239 single-writer invariant)
   - Do NOT commit docs artifacts (SUMMARY.md, STATE.md, PLAN.md) — the orchestrator commits them at completion
   </constraints>
   ",
     subagent_type="gsd-executor",
     model="{executor_model}",
     {harnessFlag}
     description="Execute ${quick_id}: ${description}"
   )
   ```
   Record `{agent_id, worktree_path, branch, expected_base, allowed_bases}`
   from the executor's return into `{quick_batches_dir}/{batch_id}/worktrees.json` with your file tool (the same shape
   `/gsd:quick`'s own worktree manifest uses).

   The next paragraph is not reached today. The dispatch gate call above passes `--single-agent`, so an
   `orchestrator-worktree` host gets `isolation` `none`. The paragraph keeps the value of each placeholder
   for a site that can process-spawn (#5934).

   **`isolation == "orchestrator-worktree"`:** GSD creates the worktree
   (`gsd_run query worktree.create --manifest "@run:quick_batches_dir/{batch_id}/worktrees.json" --agent-id ... --path ... --branch ... --base ... --root ... --files '{plan_files}' --deletions '{plan_deletions}'`: the manifest path, and the item PLAN.md's `files_modified` and `files_deleted`, space-separated, each single-quoted, `'` as `'\''`). Then GSD
   process-spawns the executor.
   It uses `inspect-dispatch-isolation --json
   --cwd-target --prompt-file` (a read that records nothing), following `gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md`'s
   "orchestrator-worktree" section
   — reuse that mechanism verbatim, substituting this item's values
   for the placeholders that fragment's compose step lists (#5934). A quick
   item has no phase and no phase-plan-index `id`, so each one has a value below
   or is not applicable, and no literal `{...}` placeholder may reach the
   executor prompt or the worker-record summary path:
   - `{plan_number}` = `${quick_id}`, `{phase_dir}` = `${ITEM_DIR}`,
     `{plan_file}` = `${quick_id}-PLAN.md`.
   - `{plan_padded}` = `${quick_id}`, so the worker-record summary path is
     `${ITEM_DIR}/${quick_id}-SUMMARY.md`.
   - `{GSD_WS}` = this run's `GSD_WS` (`--ws <name>`, or empty).
   - `{project_rel}` = `quick_dir_rel` with its last part `quick` replaced by `PROJECT.md`.
   - `{phase_number}`, `{phase_name}` and `{plan_id}` are not applicable. The
     prompt header line reads `Execute quick item ${quick_id}.` in place of
     `Execute plan {plan_number} of phase {phase_number}-{phase_name}.` Omit the `[gsd:dispatch phase="…" plan="…"]`
     marker line: the guard that reads it gates harness-worktree Agent dispatches, not this
     process spawn, so a worker spawn has no use for it. (The marker's `phase` value is any string without `"`,
     `]` or a line break; only the prose fallback frame `execute plan … of phase …` takes a numeric token.
     `/gsd:quick` keys its own executor marker `quick-<quick_id>`.)

   **`isolation == "none"`:** no worktree. Dispatch the executor inline on the
   primary checkout (same prompt, minus the worktree-only framing), one item
   at a time — `EXEC_CONCURRENCY` is already forced to 1 in this mode.
   **Sequential-dispatch check (#6594):** before each inline executor, read and execute the
   "Sequential-dispatch check" section of `gsd-core/workflows/execute-phase/steps/sequential-root-pin.md`
   (this includes a gate that answered `none`). On
   `PROTECTED_SEQUENTIAL_DISPATCH`, ask its one question and do not dispatch until it passes.
   **Record the HEAD the executor left behind (#6203):** the executor's commits
   move the primary checkout's HEAD, which is the batch's own movement, not a
   divergence. After each inline executor returns, run this call,
   so `/gsd:quick-batch --resume` expects that HEAD:

   ```bash
   gsd_run quick-batch update --run {run} --record-head
   ```

   **Durable worktree-recovery persistence (#3677 — `harness-worktree`
   only, skip for `none`):** immediately after
   recording `{agent_id, worktree_path, branch, expected_base}` into the
   worktree manifest above, ALSO persist the same
   triple durably onto this item in `BATCH.json`. With your file tool, write this array
   to the file `{quick_batches_dir}/{batch_id}/dispatch-update.json`, as valid JSON:
   `[{"quickId":"{quick_id}","dispatchedWorktree":"{worktree_path}","dispatchedBranch":"{branch}","dispatchedBase":"{expected_base}"}]`
   Never write these values into shell code. Store the update, then remove the file:
   ```bash
   gsd_run quick-batch update --run {run} --updates-file "@run:quick_batches_dir/{batch_id}/dispatch-update.json"
   ```
   ```bash
   BATCHES_DIR=$(gsd_run run get quick_batches_dir --run {run} --raw) || exit
   rm -f -- "$BATCHES_DIR/{batch_id}/dispatch-update.json"
   ```
   A RESUMED coordinator's Step 7
   (`merge-wave.md`) reads this triple from BATCH.json
   It does so for any item the crash-window guard above did NOT re-dispatch.

   > **ORCHESTRATOR RULE — CODEX RUNTIME**: after each `Agent()` call above, wait for it to return before starting the next worktree create.

4. **After every item dispatched this round returns:** verify
   `{item_dir}/{quick_id}-SUMMARY.md` exists. If missing, the item stays
   `pending`/its worktree preserved for diagnosis rather than guessing
   completion — do not proceed to merge for it this round.

Continue to Step 7 once every eligible item has been dispatched (across
however many rounds backpressure required) and returned.
