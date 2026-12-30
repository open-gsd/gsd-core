**Step 5.6: Pre-dispatch artifact commit (worktree mode only)**

From the caller: `USE_WORKTREES`, `ISOLATION`, `QUICK_DIR`, `quick_id`, `DISCUSS_MODE`, `RESEARCH_MODE`, `DESCRIPTION`. Write their values into each block that reads them; `DESCRIPTION` is user text, so read it from its temp file as the caller says.

When `USE_WORKTREES !== "false"`, commit PLAN.md — plus CONTEXT.md and/or RESEARCH.md
when the discussion/research phases produced them — to the current branch **before**
spawning the executor. This ensures the worktree inherits these artifacts at its branch
HEAD so the executor can read them via a worktree-rooted path — avoiding the main-repo
path priming that triggers CC #36182 path-resolution drift, and avoiding the locked
decisions (CONTEXT.md) and research findings (RESEARCH.md) being stranded outside the
worktree while only PLAN.md reaches it (#4996).

Skip this step entirely if `USE_WORKTREES === "false"` (non-worktree mode: these artifacts
are committed in Step 8 as usual). With `commit_docs` on, no commit is made and this step switches
to sequential when `worktree.base-check` reports `shouldDegrade`, or when there is something to
commit and it reports `head-matches-fork` or `fork-from-head-observed`, where the commit itself
would move HEAD past the fork base (#6687). After a switch, `USE_WORKTREES=false` and
`ISOLATION=none` replace the values the isolation gate resolved, from Step 6 on: restore these, not
the gate's, in every later tool call.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: this block did not run" >&2; exit 1; }
QUICK_PLAN_PARENT=""
QUICK_PLAN_COMMIT=""
if [ "${USE_WORKTREES}" != "false" ]; then
  COMMIT_DOCS=$(gsd_run query config-get commit_docs --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "true")
  # pre-dispatch plan commit — PLAN.md is always in scope. CONTEXT.md/RESEARCH.md
  # join it only when their phase actually ran AND actually produced a file — a
  # mode flag alone is not proof the file exists (#4996). An array (not a
  # space-joined string) keeps each path a single git argument under `set -u`
  # word-splitting rules (ShellCheck SC2086).
  QUICK_PREDISPATCH_PATHS=("${QUICK_DIR}/${quick_id}-PLAN.md")
  if [ "${DISCUSS_MODE}" = "true" ] && [ -f "${QUICK_DIR}/${quick_id}-CONTEXT.md" ]; then
    QUICK_PREDISPATCH_PATHS+=("${QUICK_DIR}/${quick_id}-CONTEXT.md")
  fi
  if [ "${RESEARCH_MODE}" = "true" ] && [ -f "${QUICK_DIR}/${quick_id}-RESEARCH.md" ]; then
    QUICK_PREDISPATCH_PATHS+=("${QUICK_DIR}/${quick_id}-RESEARCH.md")
  fi
fi
# #6687: ask Step 6's question before committing. `head-matches-fork` and
# `fork-from-head-observed` count too: both hold only while HEAD does not move, so the commit
# would void them and Step 6 would then degrade the run. With nothing to commit HEAD stays put.
if [ "${USE_WORKTREES}" != "false" ] && [ "$COMMIT_DOCS" != "false" ] && [ "${ISOLATION:-}" = "harness-worktree" ]; then
  _QUICK_PRE_DEGRADE=$(gsd_run query worktree.base-check --mode "$ISOLATION" --pick shouldDegrade 2>/dev/null || true)
  _QUICK_PRE_REASON=$(gsd_run query worktree.base-check --mode "$ISOLATION" --pick reason 2>/dev/null || true)
  # List untracked and ignored artifacts whatever git status is configured to show.
  _QUICK_PRE_PENDING=$(git status --porcelain --untracked-files=normal --ignored -- "${QUICK_PREDISPATCH_PATHS[@]}" 2>/dev/null || true)
  if [ "$_QUICK_PRE_DEGRADE" = "true" ] || { [ -n "$_QUICK_PRE_PENDING" ] && { [ "$_QUICK_PRE_REASON" = "head-matches-fork" ] || [ "$_QUICK_PRE_REASON" = "fork-from-head-observed" ]; }; }; then
    _QUICK_PRE_MSG=""
    if [ "$_QUICK_PRE_DEGRADE" = "true" ]; then
      _QUICK_PRE_MSG=$(gsd_run query worktree.base-check --mode "$ISOLATION" --pick message 2>/dev/null || true)
    fi
    if [ -z "$_QUICK_PRE_MSG" ]; then
      _QUICK_PRE_MSG="⚠ [#6687] The pre-dispatch plan commit would move HEAD past the worktree fork base; running sequentially without it."
      # Orchestrator mode reports `baseref-head` exactly when worktree.baseRef is already "head".
      if [ "$(gsd_run query worktree.base-check --mode orchestrator-worktree --pick reason 2>/dev/null || true)" != "baseref-head" ]; then
        _QUICK_PRE_MSG="$_QUICK_PRE_MSG Set worktree.baseRef: \"head\" to keep worktree dispatch."
      fi
    fi
    printf '%s\n' "$_QUICK_PRE_MSG" >&2
    echo "⚠ [#6687] USE_WORKTREES=false and ISOLATION=none replace the gate's values from Step 6 on." >&2
    USE_WORKTREES=false
    ISOLATION=none
    # Record the fallback where it is decided (#3045), a new decision: a held answer is never harness-worktree.
    gsd_run query dispatch-isolation --raw ${quick_id:+--phase} ${quick_id:+"quick-${quick_id}"} ${GSD_WS:+--ws=${GSD_WS##* }} --force-isolation "$ISOLATION" >/dev/null 2>&1 || true
  fi
fi
if [ "${USE_WORKTREES}" != "false" ]; then
  if [ "$COMMIT_DOCS" != "false" ]; then
    git add "${QUICK_PREDISPATCH_PATHS[@]}"
    # No-op skip if nothing actually staged (idempotent re-runs).
    if git diff --cached --quiet -- "${QUICK_PREDISPATCH_PATHS[@]}"; then
      echo "ℹ Pre-dispatch artifact commit skipped (no staged changes)"
    else
      # Run hooks normally (#2924). If a project opts out via
      # workflow.worktree_skip_hooks=true, honor that opt-in only.
      SKIP_HOOKS=$(gsd_run query config-get workflow.worktree_skip_hooks --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "false")
      if [ "$SKIP_HOOKS" = "true" ]; then
        git commit --no-verify -m "docs(${quick_id}): pre-dispatch artifacts for ${DESCRIPTION}" -- "${QUICK_PREDISPATCH_PATHS[@]}" \
          || { echo "ERROR: pre-dispatch artifact commit failed (--no-verify path). Aborting before executor dispatch." >&2; exit 1; }
      else
        git commit -m "docs(${quick_id}): pre-dispatch artifacts for ${DESCRIPTION}" -- "${QUICK_PREDISPATCH_PATHS[@]}" \
          || { echo "ERROR: pre-dispatch artifact commit failed — likely a pre-commit hook failure. Fix the hook output above (or set workflow.worktree_skip_hooks=true to bypass) and re-run." >&2; exit 1; }
      fi
      QUICK_PLAN_COMMIT=$(git rev-parse HEAD)
    fi
  fi
  if [ -z "$QUICK_PLAN_COMMIT" ]; then
    QUICK_PLAN_COMMIT=$(git rev-parse HEAD)
  fi
  # #5209: the alternate base is the PLAN commit's immediate parent, read AFTER the
  # commit attempt so it holds whether the planner already committed the plan or this
  # step just did. Empty when docs commits are off and for a root commit.
  if [ "$COMMIT_DOCS" != "false" ]; then
    _GSD_PLAN_AT=$(git log -1 --format=%H -- "${QUICK_DIR}/${quick_id}-PLAN.md" 2>/dev/null || true)
    [ -n "$_GSD_PLAN_AT" ] || _GSD_PLAN_AT="$QUICK_PLAN_COMMIT"
    QUICK_PLAN_PARENT=$(git rev-parse --verify --quiet "${_GSD_PLAN_AT}^" 2>/dev/null || true)
  fi
fi
```
