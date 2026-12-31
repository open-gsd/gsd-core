# Protected-branch warning for `branching_strategy: none` (#3552)

Run this from the `handle_branching` step's `"none"` arm, after deciding to
continue on the current branch. It warns without refusing execution — the
`"none"` strategy still runs on whatever branch it started on.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
CURRENT_BRANCH=$(git branch --show-current 2>/dev/null || true)
: "${GSD_WS?}"
IS_PROTECTED=$(gsd_run query git.base-branch --is-protected "$CURRENT_BRANCH" ${GSD_WS:+--ws=${GSD_WS##* }}) || { echo "⚠ git.base-branch --is-protected failed; the step goes on without the answer" >&2; IS_PROTECTED=unknown; }
if [ "$IS_PROTECTED" = true ]; then
  echo "⚠ Current branch '$CURRENT_BRANCH' is a protected branch; branching_strategy=none will continue here." >&2
elif [ -z "$IS_PROTECTED" ] || [ "$IS_PROTECTED" = unknown ]; then
  echo "⚠ Could not determine whether '$CURRENT_BRANCH' is protected — the query failed. Continuing." >&2
fi
```

The `IS_PROTECTED=unknown` value for a failed call, and the second `elif`, exist
so a failed or missing `gsd_run` invocation degrades **visibly** (an explicit
"could not determine" warning) rather than silently reading as "not
protected" under `set -e` (#3648 review, round 5).
