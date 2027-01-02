# Sequential root pin (#4254)

Apply response_language to all user-facing prose — narration between tool calls, status
updates, progress notes, and findings included; preserve code, paths, and identifiers.

Read and execute this fragment from `execute-phase.md`'s **Sequential mode** branch before
composing any sequential dispatch prompt. It owns the sequential root-pin build-time embed,
the `<required_reading>` root substitution, and the wave serialization rules.

## Sequential-dispatch check (#6594)

Run this section immediately before every **sequential** executor dispatch: the `Agent()` call, or
inline executor, that omits `isolation="worktree"` (execute-phase "Sequential mode"; quick Step 6
when `ISOLATION=none`; quick-batch `isolation == "none"`; execute-plan Pattern A when isolation is
none or degraded). The sequential executor's step 0 (`agents/gsd-executor.md`) refuses every commit
when `git.base-branch --is-protected` is not `false`, so dispatching onto a protected branch without
`git.allow_default_branch_commits: true` burns an executor run on a guaranteed refusal. This check
asks the executor's own query first. Run it right before composing the dispatch. Worktree-isolated
dispatch does not run it, and `handle_branching` does not read this file.

A caller with a run record writes its run id for `{run}`. A caller without one removes `--run {run}` and, when it
works in a workstream, adds `--ws <name>`.

```bash
gsd_run check sequential-dispatch --run {run}
```

The answer has `block`, `reason`, `message` and `branch`. When `reason` is `protection-unknown`, show `message` and
continue.

**If the output contains `PROTECTED_SEQUENTIAL_DISPATCH`** (`block` is true): do not dispatch the executor. Ask the user
once with `AskUserQuestion` (when `TEXT_MODE` is active, a plain-text numbered list and the user types
the number), naming the branch and `git.allow_default_branch_commits`:

1. **Allow commits on this branch for this project** — run
   `gsd_run query config-set git.allow_default_branch_commits true --run {run}` (the same rule for `{run}`), then re-run this check. It now passes.
2. **Create a branch** — the user creates or switches to a branch, then this check is re-run on it.
3. **Stop** — end the run without dispatching.

The check blocks on every answer of the protection query except `false`, matching the executor's `!= "false"` predicate.
A non-zero exit (for example a shell that does not find `gsd_run`)
also means stop: do not dispatch.

Never dispatch the sequential executor while this check halts. Only the "could not
determine" warning continues: the executor's own fail-closed refusal still applies.

## Root pin — ORCHESTRATOR build-time embed (#4254; NOT a sub-agent runtime step)

Before this dispatch, read `gsd-core/references/worktree-path-safety.md` step 0p
("Supplied-root pin") and copy its guard template into this prompt inside a
`<project_root_pin>` block, substituting `{PINNED_ROOT}` with the literal value of
`$ORCHESTRATOR_WT` resolved at execute_waves entry, shell-single-quoted per that section's
composition contract — the dispatched prompt must carry the bound, runnable guard verbatim;
do not pass this instruction through in its place. The template has no quotes of its own, so the
substituted value must carry its own `'...'` (`/tmp/my repo` goes in as `'/tmp/my repo'`); never
insert the raw path.

In this dispatch's `<required_reading>`, also replace the self-derivation line
`PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)` with
`PROJECT_ROOT='<the same literal $ORCHESTRATOR_WT>'` — a sequential executor must never
re-derive its root from its own (possibly drifted) cwd. This substitution is sequential-mode
ONLY: worktree-mode dispatches keep the self-derived line — an isolated executor's own
toplevel IS its correct (and intentionally different) worktree, and substituting the
orchestrator's root there would break every worktree-mode dispatch.

## Wave serialization (moved verbatim from the host step — ADR-857 Phase 6 ceiling, #1168)

When worktrees are disabled for a plan (per-plan or project-level), that plan's executor runs
on the main working tree. If **any** plan in the current wave dropped to sequential mode,
execute the affected plan(s) **one at a time** to avoid concurrent writes to the main working
tree — plans in the same wave that retained worktree isolation can still run in parallel
alongside the sequential ones, but two non-worktree plans in the same wave must serialize.
When the project-level `USE_WORKTREES=false`, all plans in the wave serialize regardless of
the `PARALLELIZATION` setting.

## TDD gate split (#4696)

A plan stored in step 2.5 as `TDD_GATE_SPLIT=true` is in Sequential mode on purpose. Its single
`Agent()` call is replaced by the two foreground dispatches of Part 2 of
`gsd-core/workflows/execute-phase/steps/tdd-gate-split-dispatch.md`; follow that part now.
