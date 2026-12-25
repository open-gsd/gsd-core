@~/.claude/gsd-core/references/response-language-directive.md

<purpose>
Create a clean branch for pull requests by filtering .planning/ paths out of the
cherry-picked history. Two modes, selected by the `planning.pr_strict` config key:

- **default** (`planning.pr_strict: false`) — the PR branch contains code changes and
  structural planning state. Reviewers don't see GSD transient artifacts (PLAN.md,
  SUMMARY.md, CONTEXT.md, RESEARCH.md, etc.), but milestone archives, STATE.md,
  ROADMAP.md, and PROJECT.md changes are preserved.
- **strict** (`planning.pr_strict: true`) — *every* .planning/ path is filtered out,
  structural files included. This is what makes `planning.commit_docs: true` safe for a
  project that versions its planning tree locally but publishes none of it: planning state
  keeps real git history (so `/gsd:undo` and revert paths have something to restore) and
  executor worktrees still find their PLAN.md, while the public PR carries nothing from
  `.planning/`.

The filter covers the project's own `.planning/`: the one of the directory the command runs
for. A `.planning/` directory of another project in the same repository counts as ordinary files.

Uses git cherry-pick with path filtering to rebuild a clean history.
</purpose>

<process>

<step name="detect_state">
Parse `$ARGUMENTS` for target branch. If no argument is supplied, detect the
default branch via the single resolver (#1146).

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
# #5548: drop inherited repo-location vars (set inside git hooks) so cwd, not GIT_DIR, picks the repository.
unset GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_OBJECT_DIRECTORY GIT_DIR GIT_WORK_TREE GIT_IMPLICIT_WORK_TREE GIT_GRAFT_FILE GIT_INDEX_FILE GIT_NO_REPLACE_OBJECTS GIT_REPLACE_REF_BASE GIT_PREFIX GIT_SHALLOW_FILE GIT_COMMON_DIR
CURRENT_BRANCH=$(git branch --show-current)
TARGET=${1:-$(gsd_run query git.base-branch)}
# #5972: `gh --base` takes the bare branch name; git operations keep the full ref in $TARGET.
PR_BASE=$(git remote 2>/dev/null | T="$TARGET" awk 'index(ENVIRON["T"], $0 "/") == 1 && length($0) > best { best = length($0) } END { t = ENVIRON["T"]; b = (best && length(t) > best + 1) ? substr(t, best + 2) : t; if (substr(b, 1, 1) == "-") b = t; print b }')
```

Check preconditions. Run the bash blocks of this step and of the later steps in one shell session, in order (they share variables):
- Must be on a feature branch (not main/master)
- Must have commits since the last published tip (or ahead of target when nothing was published)
- Working tree must be clean

```bash
# Resolve the filter mode from config. A non-zero exit or an unset key means the default
# mode; only the literal string `true` selects strict.
PR_STRICT=$(gsd_run query config-get planning.pr_strict --raw 2>/dev/null)
if [ "$PR_STRICT" = "true" ]; then PR_MODE="strict"; else PR_MODE="default"; PR_STRICT="false"; fi
```

Resolve the project root now, once, while the current branch still has its `.planning/` on disk
(#7150). It is shown below as `Root`: carry that value as `$PROJECT_ROOT` into every later block.

```bash
WORKTREE=$(gsd_run query project-context --raw)
PROJECT_ROOT=$(gsd_run query project-context --pick projectRoot)
# Never leave this work tree: a linked worktree or a parent workspace can resolve elsewhere.
# With no `.planning/` found, `projectRoot` is only the start directory.
[ -d "$PROJECT_ROOT/.planning" ] && [ "$(cd "$PROJECT_ROOT" && gsd_run query project-context --raw)" = "$WORKTREE" ] || PROJECT_ROOT=$WORKTREE
# The branch changed the start directory's `.planning/`, even on a merged side branch: stay there.
[ -z "$(git log -1 --full-history --format=%h --end-of-options "$TARGET..$CURRENT_BRANCH" -- .planning)" ] || PROJECT_ROOT=$PWD
# The later blocks of this shell session run from the project root.
cd "$PROJECT_ROOT" || exit 1
```

**Canonical path declarations.** These three lines are the single source of truth for the
whole command. `create_pr_branch` derives *which paths it removes* from them, and `verify`
derives *which paths must not appear* from the same three lines — so the two steps cannot
disagree about what the filter promised. Declare them exactly once; do not restate either
list anywhere else in this file. Their literal values are drift-guarded (`npm run lint:ci`,
`scripts/lint-pr-branch-pattern-drift.cjs`) against the canonical `src/pr-branch-patterns.cts`
constants — change one side and update the other, or the guard fails.

```bash
# Transient planning subdirectories — reviewer noise (PLAN.md, SUMMARY.md, CONTEXT.md,
# RESEARCH.md, and friends). Filtered out in BOTH modes.
TRANSIENT_DIRS="phases quick research threads todos debug seeds codebase ui-reviews"

# Structural planning files — repository planning state. Preserved in default mode,
# filtered out in strict mode. Anchored on both alternatives so `.planning/STATEX.md`
# and `.planning/STATE.md.bak` are NOT treated as structural. The milestones
# alternative matches only FILES directly under `.planning/milestones/` (e.g.
# `v1.0-ROADMAP.md`) — not a `<milestone>-phases/` subdirectory nested there. That
# subdirectory is reviewer noise, not structural state (#4605); it falls through to
# `$MILESTONE_PHASES_RE` below instead.
STRUCTURAL_RE="^\.planning/(STATE|ROADMAP|MILESTONES|PROJECT|REQUIREMENTS)\.md$|^\.planning/milestones/[^/]+\.md$"

# Milestone-scoped phase-plan directories — the same reviewer noise as
# `$TRANSIENT_DIRS`'s `phases` entry, but nested per-milestone once a project has
# passed at least one milestone: `.planning/milestones/<milestone>-phases/`. The
# milestone slug (`v1.0`, `m2`, ...) varies per project, so this is declared as a
# shape, not a literal path — a single path segment standing in for the slug,
# anchored the same way `$STRUCTURAL_RE`'s alternatives are (#4605).
MILESTONE_PHASES_RE="^\.planning/milestones/[^/]+-phases/"
```

Derive the mode's two projections — `FILTER_PATHS` (what `create_pr_branch` removes from
each cherry-picked commit) and `FORBIDDEN_RE` (what `verify` asserts is absent):

```bash
if [ "$PR_STRICT" = "true" ]; then
  FILTER_PATHS=".planning/"
  FORBIDDEN_RE="^\.planning/"
else
  # One path per LINE, not per space (#4605) — see create_pr_branch's consumption
  # loop: a discovered `<milestone>-phases/` directory can contain a space, so
  # whitespace cannot be the delimiter. Rewrapped through unquoted command
  # substitution (gsd-core#4109): a bare `$VAR` word-splits under bash but not
  # zsh, collapsing every element onto one iteration there.
  FILTER_PATHS=$(for d in $(printf '%s' "$TRANSIENT_DIRS"); do printf '.planning/%s/\n' "$d"; done)
  FORBIDDEN_RE="^\.planning/($(echo "$TRANSIENT_DIRS" | tr ' ' '|'))/|$MILESTONE_PHASES_RE"

  # $MILESTONE_PHASES_RE is a shape, not a path — create_pr_branch's filter loop
  # needs concrete paths to `git rm`, so resolve which `<milestone>-phases/`
  # directories actually exist in this worktree (#4605). A project with no
  # milestones yet (`.planning/milestones/` absent) yields nothing here, same as
  # any other empty FILTER_PATHS entry. `-exec printf ... \;` rather than
  # `for D in $(find ...)`: a `for` over unquoted `find` output word-splits a
  # milestone slug containing a space into two spurious entries (ShellCheck
  # SC2044) — the exact class of bug #4109 already fixed once in this file.
  # `2>/dev/null` also swallows a genuine `find` failure (e.g. an unreadable
  # `.planning/milestones/`), not just the expected-absent case — the unsafe
  # direction, since a real failure then silently leaves those paths
  # unfiltered rather than aborting. Accepted here because `$FORBIDDEN_RE`
  # still asserts their absence downstream in `verify`, catching what this
  # step misses.
  if [ -z "${PROJECT_ROOT:-}" ]; then
    echo "PROJECT_ROOT is not set: on the feature branch ($(printf '%s' "${CURRENT_BRANCH:-the one being filtered}" | LC_ALL=C tr -c '[:print:]' '?')), not the PR branch, run the detect_state block that resolves it, then repeat from this block with that value." >&2
    exit 1
  fi
  cd "$PROJECT_ROOT" || exit 1
  MILESTONE_PHASE_DIRS=$(find .planning/milestones -mindepth 1 -maxdepth 1 -type d -name '*-phases' -exec printf '%s/\n' {} \; 2>/dev/null)
  # Appended as its own LINE, and only when non-empty so no blank entry is
  # introduced. The separator is a literal newline inside the quotes — `$(...)`
  # has already stripped the trailing one off each side.
  if [ -n "$MILESTONE_PHASE_DIRS" ]; then
    FILTER_PATHS="${FILTER_PATHS}
${MILESTONE_PHASE_DIRS}"
  fi
fi
```

The preconditions below read the filter projections above, so they come first.

```bash
# TARGET comes from config; git gets only its sha, and an option-like or unknown target stops at the lookup.
unset TO
_T=$(printf '%s' "$TARGET" | LC_ALL=C tr -c '[:print:]' '?')
[ -n "$CURRENT_BRANCH" ] || { echo "Detached HEAD: check out a branch." >&2; exit 1; }
TARGET_SHA=$(git rev-parse -q --verify "refs/heads/$TARGET^{commit}" || git rev-parse -q --verify "$TARGET^{commit}") || { printf '%s\n' "Unknown target: $_T" >&2; exit 1; }
PR_BRANCH="${CURRENT_BRANCH}-pr"
_P=$(printf '%s' "$PR_BRANCH" | LC_ALL=C tr -c '[:print:]' '?')
_B=$(printf '%s' "$CURRENT_BRANCH" | LC_ALL=C tr -c '[:print:]' '?')
CUR=refs/heads/$CURRENT_BRANCH
TIP=$(git rev-parse "$CUR")
# Keyed by mode (strict skips more). refkey STR: one valid ref component, injective, never a
# key prefix: %, /, controls, non-ASCII and git-forbidden bytes become %XX; over 200 chars: %H, then the blob sha.
refkey() { _k=$(printf %s "$1" | od -An -v -tu1 | LC_ALL=C awk 'BEGIN{ORS=""}{for(i=1;i<=NF;i++){b=$i;c=sprintf("%c",b);if(b<32||b>126||index("%/ ~^:?*[\\.@",c))printf "%%%02X",b;else printf "%s",c}}'); [ ${#_k} -gt 200 ] && _k=%H$(printf %s "$1" | git hash-object --stdin); printf %s "$_k"; }
REF_KEY="$PR_MODE/$(refkey "$TARGET")/$(refkey "$CURRENT_BRANCH")"
MARKER_REF="refs/gsd/pr-published/$REF_KEY"
PENDING_REF="refs/gsd/pr-built/$REF_KEY"
PR_TIP_REF="refs/gsd/pr-built-head/$REF_KEY"
PR_BRANCH_TIP=$(git rev-parse -q --verify "refs/heads/$PR_BRANCH")

# shq STR — STR shell-quoted for printed commands.
shq() { case "$1" in ''|*[!A-Za-z0-9._/@%+=:,-]*) printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")" ;; *) printf %s "$1" ;; esac; }

# _to CMD... — CMD capped at ${TO:-10}s by gsd_run run-with-timeout; walks use TO=60.
# Lookups get 10s; walks get 60s, over 10x the worst durations in docs/research/data/2026-12-15-pr-branch-timeout-evidence.tsv.
_to() { gsd_run run-with-timeout "${TO:-10}" -- "$@"; }
# ahead GIT-ARGS... — bounded git over the commits of $TIP that no $BASE sha and not the target holds.
ahead() { local _h; set -- "$@" "$TIP" --not; for _h in $(printf '%s' "$BASE"); do set -- "$@" "$_h"; done; _to git "$@" "$TARGET_SHA"; }
# rel — repo-top paths made relative to the project (the cwd is the project root, or the checkout top for a root outside it):
# inside paths lose the prefix, so they match ^\.planning/ like the filter paths; outside paths get ../ and never match it.
rel() { P=$(git rev-parse --show-prefix 2>/dev/null) awk 'BEGIN{p=ENVIRON["P"]} p!=""{$0=index($0,p)==1?substr($0,length(p)+1):"../" $0}1'; }
# picked SHA — rc 0 when the pick step would pick SHA, or its lookup fails.
picked() { local F; F=$(set -o pipefail; _to git diff-tree --root -z --no-commit-id --name-only -r "$1" | LC_ALL=C tr '\0' '\n' | rel) || return 0; [ -n "$F" ] && { grep -qv '^\.planning/' <<<"$F" || { [ "$PR_STRICT" != true ] && grep -Eq "$STRUCTURAL_RE" <<<"$F"; }; }; }

# BASE bounds every commit range below: the last published tip when still an ancestor, else the published copies
# of a rewritten history (one sha per line of work), else $TARGET. Ranges end at $TIP, the tip that gets recorded.
BASE="$TARGET_SHA"
PENDING_TIP=$(git rev-parse -q --verify "$PENDING_REF")
MARKER_TIP=$(git rev-parse -q --verify "$MARKER_REF")
# The published-state template settles these when an earlier publish left a ref or a -pr branch.
PR_BRANCH_MERGED=
PENDING_VERDICT=
LOOKUP_FAILED=
KEEP=
settle_pending() { :; }
PUBLISHED_STATE_NEEDED=
PUBLISHED_STATE_DONE=
[ -z "$PENDING_TIP$MARKER_TIP$PR_BRANCH_TIP" ] || { PUBLISHED_STATE_NEEDED=1; echo "Earlier publish found: read the published-state template, then run the next block."; }
```

When the block above prints `Earlier publish found`, read `gsd-core/workflows/pr-branch/templates/published-state.md` now and run its bash block. A first publish skips it.

```bash
# The filter below removes files from the index AND the working tree before each
# commit lands, and this command switches branches underneath the user's own
# checkout. An uncommitted edit to a tracked file would be destroyed by that, and
# git cherry-pick refuses to run against a dirty tree anyway — so fail here, where
# the message is legible, rather than midway through the cherry-pick loop.
DIRTY=$(git status --porcelain --untracked-files=no)
# Without the published-state template BASE would fall back to $TARGET and the pending build would go unseen.
[ -z "$PUBLISHED_STATE_NEEDED" ] || [ -n "$PUBLISHED_STATE_DONE" ] || { echo "Earlier publish found: read the published-state template and run its block first." >&2; exit 1; }
if [ -n "$DIRTY" ]; then
  echo "Working tree has uncommitted changes — commit or stash them first:" >&2
  echo "$DIRTY" >&2
  exit 1
fi

# A -pr branch checked out in another worktree cannot be reset: refuse before handle_sub_repos pushes or opens PRs.
PR_WT=$(_to git for-each-ref --format='%(worktreepath)' "refs/heads/$PR_BRANCH") || { echo "Cannot list the worktrees; re-run." >&2; exit 1; }
[ -z "$PR_WT" ] || { printf '%s\n' "$_P is checked out in $(printf '%s' "$PR_WT" | LC_ALL=C tr -c '[:print:]' '?'): check out another branch there, then re-run." >&2; exit 1; }
# A leftover -pr branch is reset only when already merged. Refuse before handle_sub_repos pushes or opens PRs.
[ -z "$PR_BRANCH_TIP" ] || [ -n "$PR_BRANCH_MERGED" ] || [ -z "$LOOKUP_FAILED" ] || { printf '%s\n' "Cannot check whether $_P is merged. Re-run, or discard it, then re-run:" >&2; echo "  discard: git branch -D $(shq "$PR_BRANCH")" >&2; exit 1; }
if [ -n "$PR_BRANCH_TIP" ] && { [ -z "$PR_BRANCH_MERGED" ] || [ "$PENDING_VERDICT" = unproven ]; }; then
  if [ -z "$PR_BRANCH_MERGED" ]; then printf '%s\n' "$_P exists and is not merged into $_T (if it was merged on a remote $_T, update $_T and re-run). Else choose one, then re-run:" >&2
  else printf '%s\n' "$_P is merged into $_T but no longer holds the pending build $PENDING_TIP. Choose one, then re-run:" >&2; fi
  if [ "$PENDING_VERDICT" != promote ] && [ "$PENDING_VERDICT" != stale ] && git rev-parse -q --verify "$PENDING_REF" >/dev/null; then
    echo "  published (re-anchor): git update-ref $(shq "$MARKER_REF") \$(git rev-parse $(shq "$PENDING_REF")) && git branch -D $(shq "$PR_BRANCH") && $DISCARD_PENDING" >&2
    echo "  discard: git branch -D $(shq "$PR_BRANCH") && $DISCARD_PENDING" >&2
  else
    echo "  discard: git branch -D $(shq "$PR_BRANCH")" >&2
  fi
  exit 1
fi
settle_pending
AHEAD=$(ahead rev-list --count) || { echo "Cannot count the commits; re-run." >&2; exit 1; }
if [ "$AHEAD" = "0" ]; then
  printf '%s\n' "No commits ahead of the last published tip (or $_T) — nothing to filter."
  exit 0
fi
```

Display:
```
### GSD ► PR BRANCH

Branch: {CURRENT_BRANCH}
Target: {TARGET}
Commits: {AHEAD} ahead
Mode:    {PR_MODE}  (planning.pr_strict={PR_STRICT})
Root:    {PROJECT_ROOT}
```
</step>

<step name="handle_sub_repos">
Read the sub-repo list from config using the canonical key path — `planning.sub_repos`.
A non-zero exit code means the key is absent; treat that as "no sub-repos configured".

```bash
SUB_REPOS_JSON=$(gsd_run query config-get planning.sub_repos 2>/dev/null)
if [ $? -ne 0 ] || [ -z "$SUB_REPOS_JSON" ] || [ "$SUB_REPOS_JSON" = "null" ] || [ "$SUB_REPOS_JSON" = "[]" ]; then
  : # Not configured or empty — skip to analyze_commits
fi
```

Scan each sub-repo for uncommitted changes using node (always available — avoids undeclared
jq dependency). Write dirty repo names to a temp file so the list survives across
subsequent command executions:

```bash
DIRTY_FILE=$(mktemp)
# $ROOT scopes the sub-repo scan and the companion PRs: the project root, the current directory.
ROOT=$PWD

node -e "
  const repos = JSON.parse(process.argv[1]);
  const { execFileSync } = require('child_process');
  const path = require('path');
  const fs = require('fs');
  const root = process.argv[2];
  // realpath parity with the pr-subrepo seam's validatePath: resolve root through
  // symlinks once so the containment check below compares real paths, not text.
  let realRoot;
  try { realRoot = fs.realpathSync(root); } catch (_) { realRoot = path.resolve(root); }
  const out = [];
  for (const r of repos) {
    // Reject before any git invocation: this scan runs on raw config values,
    // ahead of the pr-subrepo seam's own validatePath guard. A traversal,
    // embedded-newline, or symlink entry here would run git outside the
    // workspace, or inject a spurious record into the dirty-file output.
    if (typeof r !== 'string' || !/^[A-Za-z0-9._\/-]+$/.test(r)) continue;
    // realpathSync follows symlinks — path.resolve only normalizes '..' textually,
    // so an in-tree symlink pointing outside root would otherwise smuggle git out.
    let resolved;
    try { resolved = fs.realpathSync(path.resolve(realRoot, r)); } catch (_) { continue; }
    if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) continue;
    try {
      const res = execFileSync('git', ['-C', resolved, 'status', '--porcelain'],
                               { encoding: 'utf8', timeout: 10_000 });
      // Exclude untracked-only repos: seam filters ?? lines, so detection must match.
      const tracked = res.split('\n').filter(l => l.length > 0 && !l.startsWith('??'));
      if (tracked.length > 0) out.push(r);
    } catch (_) {}
  }
  fs.writeFileSync(process.argv[3], out.join('\n'));
" "$SUB_REPOS_JSON" "$ROOT" "$DIRTY_FILE"

DIRTY_REPOS=$(cat "$DIRTY_FILE")
```

If `$DIRTY_REPOS` is empty, remove the temp file and continue to `analyze_commits`.

Display dirty repos and prompt the user:

```
Sub-repos with uncommitted changes:
  backend
  frontend

How should sub-repo changes be handled?
  1. all    — branch, commit (explicit files only), push -u, open companion PR per repo
  2. select — choose which sub-repos to process
  3. skip   — ignore sub-repos, continue with root repo only
```

If the user chooses **skip**, remove the temp file and continue to `analyze_commits`.

For each selected sub-repo `$REPO_REL`, delegate all git work to the `pr-subrepo` query
seam — it stages explicit changed files (never `git add -A`), creates the branch,
commits, and pushes with `--set-upstream`. Branch names include the repo slug to avoid
colliding with the root `PR_BRANCH` that `create_pr_branch` creates later:

```bash
# Replace path separators to make the name safe as a branch component
REPO_SAFE="${REPO_REL//\//-}"
SUB_BRANCH="${CURRENT_BRANCH}-${REPO_SAFE}-pr"
COMMIT_MSG="fix(${REPO_REL}): sync uncommitted changes for PR"

RESULT=$(gsd_run query pr-subrepo "$COMMIT_MSG" \
  --repo "$REPO_REL" \
  --branch "$SUB_BRANCH")
SUBREPO_EXIT=$?
```

If the seam exited non-zero (stage/commit/push failure), report its error and move on to
the next selected sub-repo. **Do not run the companion-PR step below for this repo** —
the seam's stderr already explains the failure, and the "branch pushed" path would
otherwise contradict it:

```bash
if [ "$SUBREPO_EXIT" -ne 0 ]; then
  echo "pr-subrepo failed for $REPO_REL — see error above; skipping companion PR." >&2
fi
```

Only when `$SUBREPO_EXIT` is `0`, parse the structured result with node and open the
companion PR. If `remote_slug` is null (non-GitHub remote), skip `gh pr create` and show
the push URL instead:

```bash
REMOTE_SLUG=$(node -e "
  try { console.log(JSON.parse(process.argv[1]).remote_slug || ''); } catch(_) {}
" "$RESULT")

if [ -n "$REMOTE_SLUG" ]; then
  # Defense-in-depth: $REPO_REL was already validated by the dirty-scan filter and
  # the pr-subrepo seam's validatePath, but these are separate, independent git -C
  # invocations on the same value. Resolve it through symlinks with the SAME realpath
  # containment the seam uses (path.resolve alone would not catch a symlink escape),
  # and run git against the validated absolute path rather than re-concatenating.
  SUB_REPO_DIR=$(node -e "
    const fs = require('fs'), path = require('path');
    try {
      const realRoot = fs.realpathSync(process.argv[1]);
      const resolved = fs.realpathSync(path.resolve(realRoot, process.argv[2]));
      if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) process.exit(1);
      process.stdout.write(resolved);
    } catch (_) { process.exit(1); }
  " "$ROOT" "$REPO_REL" 2>/dev/null)

  if [ -z "$SUB_REPO_DIR" ]; then
    echo "Refusing unsafe sub-repo path: $REPO_REL" >&2
    SUB_TARGET="$PR_BASE"
  else
    # Resolve base branch: use $PR_BASE if it exists in sub-repo, else fall back to
    # the sub-repo's own default branch
    if git -C "$SUB_REPO_DIR" ls-remote --exit-code --heads origin "$PR_BASE" \
         > /dev/null 2>&1; then
      SUB_TARGET="$PR_BASE"
    else
      SUB_TARGET=$(git -C "$SUB_REPO_DIR" remote show origin 2>/dev/null \
        | awk '/HEAD branch/ {print $NF}')
      SUB_TARGET="${SUB_TARGET:-main}"
    fi
  fi

  gh pr create \
    --repo "$REMOTE_SLUG" \
    --base "$SUB_TARGET" \
    --head "$SUB_BRANCH" \
    --title "$COMMIT_MSG" \
    --body "Companion PR for root repo branch \`$CURRENT_BRANCH\`."
else
  echo "No GitHub remote detected for $REPO_REL — branch pushed, open PR manually."
fi
```

After processing all selected sub-repos, remove the temp file and continue to
`analyze_commits` for the root repo.
</step>

<step name="analyze_commits">
Classify commits:

```bash
# Get all commits ahead of the base: these are the only candidates to pick
TO=60 ahead log --oneline --no-merges
REVS=$(TO=60 ahead rev-list --reverse --no-merges) || { echo "Cannot list the commits to pick; re-run." >&2; exit 1; }
INCLUDED_COMMITS=$(for H in $(printf '%s' "$REVS"); do picked "$H" && echo "$H"; done)
```

For each commit, check what it touches:

```bash
# For each commit hash. Carry `$PROJECT_ROOT` from detect_state: `.planning/` paths are read
# relative to it (#7151), and a path outside the project is non-planning.
if [ -z "${PROJECT_ROOT:-}" ] || ! cd "$PROJECT_ROOT"; then
  echo "PROJECT_ROOT is not set or cannot be entered: on the feature branch (${CURRENT_BRANCH:-the one being filtered}), not the PR branch, run the detect_state block that resolves it, then repeat from analyze_commits with that value." >&2
  exit 1
fi
FILES=$(set -o pipefail; git diff-tree --root -z --no-commit-id --name-only -r "$HASH" | LC_ALL=C tr '\0' '\n' | rel) || { echo "git could not read the commit '$HASH': see the error above." >&2; exit 1; }
NON_PLANNING=$(grep -Ecv '^(\.planning/|$)' <<<"$FILES" || true)
STRUCTURAL=$(grep -Ec "$STRUCTURAL_RE" <<<"$FILES" || true)
PLANNING_COUNT=$(grep -c "^\.planning/" <<<"$FILES" || true)
```

Classify, using `NON_PLANNING`, `STRUCTURAL`, and `PLANNING_COUNT` computed above — every arm's
condition is explicit and computable so no reading of it is ambiguous:
- **Code commits**: `NON_PLANNING > 0` and `PLANNING_COUNT == 0` → INCLUDE (both modes)
- **Mixed code+planning commits**: `NON_PLANNING > 0` and `PLANNING_COUNT > 0` → INCLUDE (both
  modes; the planning paths are filtered out by `create_pr_branch`, not the commit)
- **Structural-only planning commits**: `NON_PLANNING == 0` and `STRUCTURAL == PLANNING_COUNT`
  and `PLANNING_COUNT > 0` (every `.planning/` file touched is structural) → INCLUDE in
  **default** mode; **EXCLUDE** in strict mode, which has no structural carve-out
- **Mixed planning commits (#4447)**: `NON_PLANNING == 0` and `STRUCTURAL > 0` and
  `STRUCTURAL < PLANNING_COUNT` (some but not all `.planning/` files touched are structural —
  the rest are transient and/or the "other" bucket, e.g. `config.json`/`intel/`) → INCLUDE in
  **default** mode (the transient-dir subset of the non-structural paths is filtered out by
  `create_pr_branch`'s universal per-commit filter exactly as for a mixed code+planning commit;
  any "other" non-structural, non-transient path — `config.json`, `intel/`, etc. — is simply
  preserved, same as default mode already does for such paths on any commit); **EXCLUDE** in
  strict mode
- **Transient-only planning commits**: `NON_PLANNING == 0` and `STRUCTURAL == 0` and
  `PLANNING_COUNT > 0` → EXCLUDE (both modes)
- **Commits with no files**: `NON_PLANNING`, `STRUCTURAL` and `PLANNING_COUNT` are all 0 → EXCLUDE (both modes)

In strict mode this collapses to a single rule: `NON_PLANNING > 0` → INCLUDE, else EXCLUDE.

Display analysis:
```
Commits to include: {N} (code changes{, + structural planning — default mode only})
Commits to exclude: {N} (planning-only)
Mixed commits: {N} (code + planning — included, planning paths filtered)
Structural planning commits: {N} ({included|excluded — strict mode})
Mixed planning commits: {N} ({included — structural + transient/other, planning paths filtered|excluded — strict mode})
```
</step>

<step name="create_pr_branch">
```bash
# Create PR branch from target; -B resets a merged leftover (the preconditions refused any other).
# No time limit: a killed checkout leaves the working tree half switched.
GIT_TERMINAL_PROMPT=0 git checkout -q --no-track -B "$PR_BRANCH" "$TARGET_SHA" </dev/null || { printf '%s\n' "could not create $_P from $_T" >&2; exit 1; }
```

Cherry-pick the included commits, in order, filtering `$FILTER_PATHS` out of each one.

The filter forces every filtered path back to **exactly what the PR branch's HEAD already
has**, in both the index and the working tree. That is stricter than simply un-staging, and
both halves matter:

- `git rm -r -f --ignore-unmatch` clears the index entry (including an unmerged one) and
  removes the file the pick just wrote. It only ever touches paths that are in the index, so
  a genuinely untracked planning file of the user's is never harmed.
- `git checkout HEAD --` then restores whatever the target branch legitimately tracks at
  those paths. **Without this, un-staging a path the target branch already tracks records a
  DELETION** — the generated PR would remove the base branch's planning files. In strict mode
  that would be the base's entire `.planning/` tree.

Leaving the filtered file behind in the working tree is not an option either: a later commit
touching the same planning path makes `git cherry-pick` abort with *"untracked working tree
files would be overwritten by merge"*, and every remaining commit is silently dropped.

Carry `$PROJECT_ROOT` into this block from `detect_state`. It is not resolved again here: the
checkout above may have removed the `.planning/` that identifies the project.

```bash
if [ -z "${PROJECT_ROOT:-}" ] || ! cd "$PROJECT_ROOT"; then
  echo "PROJECT_ROOT is not set or cannot be entered: on the feature branch ($(printf '%s' "${CURRENT_BRANCH:-the one being filtered}" | LC_ALL=C tr -c '[:print:]' '?')), not the PR branch, run the detect_state block that resolves it, then repeat from analyze_commits with that value." >&2
  # Nothing is picked yet: go back to where the run started.
  if [ -z "${CURRENT_BRANCH:-}" ]; then
    echo "You are on $PR_BRANCH and nothing was picked: switch back to your feature branch and delete $PR_BRANCH." >&2
  elif [ "$(git branch --show-current)" = "$PR_BRANCH" ] && git checkout -q "$CURRENT_BRANCH"; then
    git branch -q -D "$PR_BRANCH"
  fi
  exit 1
fi
# Rewrapped through unquoted command substitution (gsd-core#4109): a bare
# `$VAR` word-splits under bash but not zsh, collapsing every element onto
# one iteration there.
PICK_FAILED=
for HASH in $(printf '%s' "$INCLUDED_COMMITS"); do
  # Exit 1 is a conflict: a filtered path is resolved below, rerere may have resolved the rest, and an
  # unmerged path halts below. Any other non-zero exit is a failed pick and halts below.
  git cherry-pick --no-commit "$HASH" || [ $? -eq 1 ] || PICK_FAILED=1

  # One path per LINE, not per space (#4605) — a discovered `<milestone>-phases/`
  # directory can contain a space, so `for P in $(printf ...)` would word-split it
  # into spurious entries. `while IFS= read -r` reads $FILTER_PATHS one line at a
  # time instead, matching the newline-safe pattern used to build $FILTER_PATHS above.
  while IFS= read -r P; do
    [ -n "$P" ] || continue
    git rm -r -f -q --ignore-unmatch -- "$P" 2>/dev/null || true
    git checkout HEAD -- "$P" 2>/dev/null || true
  done <<FILTER_PATHS_EOF
$FILTER_PATHS
FILTER_PATHS_EOF

  # #4606: a conflict on a third-bucket path (`.planning/`, neither `$FORBIDDEN_RE` nor
  # `$STRUCTURAL_RE`: what `verify` reports as `$OTHER`) is not a real conflict. A commit
  # touching only such paths is excluded, so a later included commit's diff context can
  # predate what the PR branch has. `--theirs` is $HASH's own content, the value the path
  # is owed. A path $HASH deletes has no "theirs" blob: accept the deletion, detected with
  # `git cat-file -e`, so another checkout failure is not misread as one and falls to the
  # halt below. The `git add` restages content already committed on $CURRENT_BRANCH, so it
  # is not a commit_docs bypass (#1783/#3585). The list is read one path per line, never
  # split on IFS (a path may hold a space, #4109), and snapshotted so it stays stable and
  # the body runs in this shell.
  UNMERGED_PATHS=$(git -c diff.relative=false diff -z --name-only --diff-filter=U | LC_ALL=C tr '\0' '\n' | rel)
  while IFS= read -r P; do
    [ -n "$P" ] || continue
    case "$P" in
      .planning/*) ;;
      *) continue ;;
    esac
    if echo "$P" | grep -Eq "$FORBIDDEN_RE"; then continue; fi
    if echo "$P" | grep -Eq "$STRUCTURAL_RE"; then continue; fi
    # `./`: without it `<rev>:<path>` is read from the top of the repository.
    if git cat-file -e "$HASH:./$P" 2>/dev/null; then
      git checkout --theirs -- "$P" && git add -- "$P" # gsd-scan-ignore: #4606 -- see block comment above
    else
      git rm -f -q -- "$P" 2>/dev/null || true
    fi
  done <<UNMERGED_PATHS_EOF
$UNMERGED_PATHS
UNMERGED_PATHS_EOF

  # A conflict, failed pick or failed commit: unwind and halt, or the checkout is stranded
  # mid-pick. Nothing staged (a planning-only pick) skips the commit. A failure that did not halt would let the
  # marker pass a commit that was never picked, and it would drop out of every later PR.
  if [ -n "${PICK_FAILED:-}" ] || [ -n "$(git -c diff.relative=false diff --name-only --diff-filter=U)" ] || { ! git -c diff.relative=false diff --cached --quiet && ! git commit -q -C "$HASH"; }; then
    echo "Conflict outside the .planning/ filter, or a failed pick or commit, while picking $HASH:" >&2
    git -c diff.relative=false diff --name-only --diff-filter=U >&2
    # Order matters. `--quit` drops the sequencer state but leaves the unmerged index
    # in place, and an unmerged index makes `git checkout` refuse — so reset first.
    # $PR_BRANCH is disposable and every commit on it was cherry-picked, and the
    # clean-tree precondition guarantees the user had nothing uncommitted, so a hard
    # reset here cannot destroy anything of theirs.
    git cherry-pick --quit 2>/dev/null || true
    git reset -q --hard HEAD
    if git checkout -q "$CURRENT_BRANCH"; then
      git branch -q -D "$PR_BRANCH" 2>/dev/null || true
      printf '%s\n' "Restored $_B and removed the partial $_P." >&2
    else
      # Never claim a restore that did not happen — say exactly where they are.
      printf '%s\n' "Could not return to $_B; you are still on $_P." >&2
      echo "Run: git checkout $(shq "$CURRENT_BRANCH") && git branch -D $(shq "$PR_BRANCH")" >&2
    fi
    printf '%s\n' "Fix the cause (a conflict with $_T, or the git error seen above), then re-run /gsd:pr-branch. If it came from replaying commits already published, re-anchor instead: see the WARNING above." >&2
    exit 1
  fi

  git cherry-pick --quit 2>/dev/null || true
done
```

Return to original branch:
```bash
git checkout "$CURRENT_BRANCH"
```
</step>

<step name="verify">
Assert against the **active mode's** contract — `$FORBIDDEN_RE`, the same declaration
`create_pr_branch` filtered on. Counting every `.planning/` path unconditionally would
contradict default mode, which is specified to preserve structural files: a correct run
would report itself as failed on every phase that touched STATE.md, which is every phase.

Carry `$PROJECT_ROOT` from `detect_state`, `$FORBIDDEN_RE` from the mode projections and
`$STRUCTURAL_RE` from the canonical declarations into this block.

```bash
# Fail closed (#7151): empty lists pass both gates, so a missing root, ref or read must stop.
if [ -z "${PROJECT_ROOT:-}" ] || ! cd "$PROJECT_ROOT"; then
  echo "PROJECT_ROOT is not set or cannot be entered: run the detect_state block that resolves it on ${CURRENT_BRANCH:-the feature branch}, then repeat verify with that value." >&2
  exit 1
fi
ref_ok() { git rev-parse -q --verify "$1^{commit}" >/dev/null || { printf '%s\n' "git cannot read the ref '$(printf %s "${1#refs/heads/}" | LC_ALL=C tr -c '[:print:]' '?')': check TARGET and PR_BRANCH, then repeat verify." >&2; exit 1; }; }
ref_ok "$TARGET_SHA"; ref_ok "refs/heads/$PR_BRANCH"
{ DIFF_PATHS=$(set -o pipefail; TO=60 _to git -c diff.relative=false diff -z --name-only "$TARGET_SHA"..refs/heads/"$PR_BRANCH" | LC_ALL=C tr '\0' '\n' | rel) &&
  DELETED=$(set -o pipefail; TO=60 _to git -c diff.relative=false diff -z --name-only --no-renames --diff-filter=D "$TARGET_SHA"..refs/heads/"$PR_BRANCH" | LC_ALL=C tr '\0' '\n' | rel); } ||
  { git branch -qD "$PR_BRANCH" && D=deleted || D="not deleted; run git branch -D $(shq "$PR_BRANCH") first"; printf '%s\n' "Cannot read $_P ($D); re-run." >&2; exit 1; }
FORBIDDEN=$(grep -Ec "$FORBIDDEN_RE" <<<"$DIFF_PATHS" || true)
PLANNING_TOTAL=$(grep -c "^\.planning/" <<<"$DIFF_PATHS" || true)
ALLOWED=$((PLANNING_TOTAL - FORBIDDEN))
TOTAL_FILES=$(grep -c . <<<"$DIFF_PATHS" || true)
PR_COMMITS=$(TO=60 _to git rev-list --count "$TARGET_SHA"..refs/heads/"$PR_BRANCH")

# #3679: a DELETED planning path is never legitimate — this workflow only ever
# excludes content a cherry-picked commit ADDED; pre-existing target-tracked
# planning files must survive byte-identical. The plain $DIFF_PATHS list cannot see
# status, so gate on the --diff-filter=D read, across every planning category.
PLANNING_DELETIONS=$(grep -v '^\.\./' <<<"$DELETED" | grep -c "\.planning/" || true)

# Default mode preserves anything under .planning/ that is neither transient nor
# structural — config.json, intel/, workstreams/. That is deliberate and unchanged, but it
# must not be silent: report it so the user can choose strict mode knowingly.
OTHER=$(grep "^\.planning/" <<<"$DIFF_PATHS" | grep -Ev "$FORBIDDEN_RE" | grep -Ev "$STRUCTURAL_RE" || true)
```

`$FORBIDDEN` is the pass/fail number — it must be `0`. A non-zero value means the filter
did not do what this mode promised; report it and do not tell the user to push.

`$PLANNING_DELETIONS` is a second hard gate (#3679) — it must also be `0`. A non-zero
value means the PR branch would DELETE planning files the target branch tracks
(`grep -v '^\.\./' <<<"$DELETED" | grep "\.planning/"` lists
them). That is data loss, not filtering — report it, do not tell the user to push, and
rebuild the branch.

When both gates pass, record the built tip as pending (`$TIP`, never HEAD) and the `$PR_BRANCH` tip
beside it; the next run promotes pending to published once that tip is merged. A failed write warns; it never aborts:

```bash
if [ "$FORBIDDEN" = 0 ] && [ "$PLANNING_DELETIONS" = 0 ] && [ -z "${KEEP:-}" ]; then
  _b=$(TO=60 _to git rev-parse "refs/heads/$PR_BRANCH") && printf 'update %s %s\nupdate %s %s\n' "$PR_TIP_REF" "$_b" "$PENDING_REF" "$TIP" | git update-ref --stdin || echo "WARNING: could not record $PR_TIP_REF or $PENDING_REF; next run will replay commits." >&2
fi
```

Display results:
```
✅ PR branch created: {PR_BRANCH}

Original: {AHEAD} commits, {ORIGINAL_FILES} files
PR branch: {PR_COMMITS} commits, {TOTAL_FILES} files
Mode: {PR_MODE}
Planning paths in diff: {PLANNING_TOTAL} (allowed {ALLOWED}, forbidden {FORBIDDEN} — must be 0)
Planning deletions: {PLANNING_DELETIONS} (must be 0 — #3679)

Next steps:
  git push origin {PR_BRANCH}
  gh pr create --base '{PR_BASE}' --head '{PR_BRANCH}'

Or use /gsd:ship to create the PR automatically.
```

When `$OTHER` is non-empty (default mode only — strict forbids all of it), append the following
(its paths are relative to `$PROJECT_ROOT`):
```
ℹ️  These .planning/ paths are neither transient nor structural, so default mode keeps them:
{OTHER}
    Set `planning.pr_strict: true` to keep every .planning/ path out of the PR branch.
```
</step>

</process>

<success_criteria>
- [ ] Working tree was clean before the PR branch was created
- [ ] PR branch created from target
- [ ] Planning-only commits excluded
- [ ] Zero paths matching the active mode's `$FORBIDDEN_RE` in the PR branch diff —
      strict: nothing under the project's own `.planning/`; default: none from `$TRANSIENT_DIRS`
- [ ] No `.planning/` path the target branch already tracked was deleted
- [ ] Every included commit landed — none dropped by a failed cherry-pick
- [ ] Commit messages preserved from original
- [ ] User shown next steps
</success_criteria>
