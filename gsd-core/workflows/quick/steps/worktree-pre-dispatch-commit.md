**Step 5.6: Pre-dispatch artifact commit (worktree mode only)**

From the caller: the values of Steps 2 and 5.55.

When the gate of Step 5.55 gave `use_worktrees: true`, commit PLAN.md to the current branch **before**
spawning the executor. Commit CONTEXT.md and RESEARCH.md too when the discussion/research phases produced them. Then the worktree has these artifacts at its branch
HEAD, and the executor reads them from a path in the worktree. A path of the main checkout
would cause the path-resolution drift of CC #36182. Without the commit, only PLAN.md reaches
the worktree, and the locked decisions and the research findings stay outside it (#4996).

Skip this step entirely when `use_worktrees` is false (these artifacts
are committed in Step 8 as usual). The gate of Step 5.55 already made the run sequential when this commit would move HEAD past the fork base (#6687).

The verb commits only files that exist, so a mode that wrote no file adds nothing. It commits nothing when `commit_docs` is off. It leaves out a file that git cannot add: an untracked ignored file, or a file behind a link. It runs the commit hooks unless `workflow.worktree_skip_hooks` is true (#2924). A failed hook gives `plan_commit_failed` and no commit: show the message and stop. Do not dispatch the executor.

```bash
gsd_run query git.commit-plan "docs({quick_id}): pre-dispatch artifacts for @run:{task_key}" --plan "@run:task_dir/{quick_id}-PLAN.md" --also "@run:task_dir/{quick_id}-CONTEXT.md" --also "@run:task_dir/{quick_id}-RESEARCH.md" --run {run}
```

Keep `plan_commit`, `plan_parent` and `plan_in_commit` for Step 6. `plan_in_commit` is true when a new worktree holds the plan. `plan_commit` is HEAD after this step. `plan_parent` is the parent of the commit that holds the plan (#5209). It is empty for a root commit, when `commit_docs` is off, and for a plan that git cannot add.
