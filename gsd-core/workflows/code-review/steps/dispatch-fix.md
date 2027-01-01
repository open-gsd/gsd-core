<step name="dispatch_fix">
With `--fix`, `code-review-fix.md` applies the findings of the `REVIEW.md` that was just written, or that already existed. It runs after `commit_review`, so a new report is on disk before the fixer starts. A `fix` answer of `review.scope` is the second way to this step (#4665). The scope is then empty and a report already exists.

Show this line to the user: `--fix: delegating to code-review-fix.md`.

Start the fix workflow with these arguments. `{phase}` is `values.phase` and `{run}` is the run of this workflow.

```text
Workflow(workflow="gsd-core/workflows/code-review-fix.md", args="{phase} --run {run}")
```

The run holds `--all`, `--auto` and the workstream, so the arguments do not repeat them (#7696). The fix workflow is the only owner of the fix logic. Do not copy it here.

Exit after the fix workflow completes. It ends the run and presents its own results, so do not run `present_results` or `end_run`.

Without `--fix`, skip this step and continue with `present_results`.
</step>
