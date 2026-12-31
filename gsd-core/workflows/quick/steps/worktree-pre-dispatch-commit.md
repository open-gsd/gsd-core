**Step 5.6: Pre-dispatch artifact commit (worktree mode only)**

From the caller: the values of Steps 2 and 5.55.

When the gate of Step 5.55 gave `use_worktrees: true`, commit PLAN.md — plus CONTEXT.md and/or RESEARCH.md
when the discussion/research phases produced them — to the current branch **before**
spawning the executor. This ensures the worktree inherits these artifacts at its branch
HEAD so the executor can read them via a worktree-rooted path — avoiding the main-repo
path priming that triggers CC #36182 path-resolution drift, and avoiding the locked
decisions (CONTEXT.md) and research findings (RESEARCH.md) being stranded outside the
worktree while only PLAN.md reaches it (#4996).

Skip this step entirely when `use_worktrees` is false (these artifacts
are committed in Step 8 as usual). The gate of Step 5.55 already made the run sequential when this commit would move HEAD past the fork base (#6687).

The verb commits only files that exist, so a mode that wrote no file adds nothing. It commits nothing when `commit_docs` is off. It runs the commit hooks unless `workflow.worktree_skip_hooks` is true (#2924). A failed hook gives `plan_commit_failed` and no commit: show the message and stop. Do not dispatch the executor.

```bash
gsd_run query git.commit-plan "docs({quick_id}): pre-dispatch artifacts for @run:{task_key}" --plan "{task_dir}/{quick_id}-PLAN.md" --also "{task_dir}/{quick_id}-CONTEXT.md" --also "{task_dir}/{quick_id}-RESEARCH.md" --run {run}
```

Keep `plan_commit` and `plan_parent` for Step 6. `plan_commit` is HEAD after this step. `plan_parent` is the parent of the commit that holds the plan (#5209). It is empty for a root commit, and when `commit_docs` is off.
