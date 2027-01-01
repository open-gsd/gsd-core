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
CURRENT_BRANCH=$(git branch --show-current)
TARGET=${1:-$(gsd_run query git.base-branch)} || exit
[ -n "$TARGET" ] || { echo "ERROR: git.base-branch gave no base branch." >&2; exit 1; }
# #5972: `gh --base` takes the bare branch name; git operations keep the full ref in $TARGET.
PR_BASE=$(git remote 2>/dev/null | T="$TARGET" awk 'index(ENVIRON["T"], $0 "/") == 1 && length($0) > best { best = length($0) } END { t = ENVIRON["T"]; b = (best && length(t) > best + 1) ? substr(t, best + 2) : t; if (substr(b, 1, 1) == "-") b = t; print b }')
```

Check preconditions:
- Must be on a feature branch (not main/master)
- Must have commits ahead of target
- Working tree must be clean

```bash
AHEAD=$(git rev-list --count "$TARGET".."$CURRENT_BRANCH" 2>/dev/null)
if [ "$AHEAD" = "0" ]; then
  echo "No commits ahead of $TARGET — nothing to filter."
  exit 0
fi

# The filter below removes files from the index AND the working tree before each
# commit lands, and this command switches branches underneath the user's own
# checkout. An uncommitted edit to a tracked file would be destroyed by that, and
# git cherry-pick refuses to run against a dirty tree anyway — so fail here, where
# the message is legible, rather than midway through the cherry-pick loop.
DIRTY=$(git status --porcelain --untracked-files=no)
if [ -n "$DIRTY" ]; then
  echo "Working tree has uncommitted changes — commit or stash them first:" >&2
  echo "$DIRTY" >&2
  exit 1
fi
```

Resolve the filter mode from config, under `planning.pr_strict` or the top-level `pr_strict`.
An unset key means the default mode. Only the literal string `true` selects strict. A failed
config read stops the block.

```bash
# config-get answers each spelling on its own (#5470), so ask the top-level `pr_strict` too.
PR_STRICT=$(gsd_run query config-get planning.pr_strict --default false --raw) || exit
[ "$PR_STRICT" = "true" ] || PR_STRICT=$(gsd_run query config-get pr_strict --default false --raw) || exit
if [ "$PR_STRICT" = "true" ]; then PR_MODE="strict"; else PR_MODE="default"; PR_STRICT="false"; fi
```

Resolve the project root now, once, while the current branch still has its `.planning/` on disk
(#7150). It is shown below as `Root`: carry that value as `$PROJECT_ROOT` into every later block.

```bash
WORKTREE=$(gsd_run query project-context --raw) || exit
PROJECT_ROOT=$(gsd_run query project-context --pick projectRoot) || exit
# Never leave this work tree: a linked worktree or a parent workspace can resolve elsewhere.
# With no `.planning/` found, `projectRoot` is only the start directory.
ROOT_WORKTREE=""
if [ -d "$PROJECT_ROOT/.planning" ]; then ROOT_WORKTREE=$(cd "$PROJECT_ROOT" && gsd_run query project-context --raw) || exit; fi
[ -n "$ROOT_WORKTREE" ] && [ "$ROOT_WORKTREE" = "$WORKTREE" ] || PROJECT_ROOT=$WORKTREE
# The branch changed the start directory's `.planning/`, even on a merged side branch: stay there.
[ -z "$(git log -1 --full-history --format=%h "$TARGET..$CURRENT_BRANCH" -- .planning)" ] || PROJECT_ROOT=$PWD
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
Read the sub-repo list by its canonical key path: `gsd_run query config-get planning.sub_repos`.
An absent key answers `[]`. Treat that as "no sub-repos configured". A failed read stops the block.

```bash
SUB_REPOS_JSON=$(gsd_run query config-get planning.sub_repos --default "[]") || exit
if [ -z "$SUB_REPOS_JSON" ] || [ "$SUB_REPOS_JSON" = "null" ] || [ "$SUB_REPOS_JSON" = "[]" ]; then
  : # Not configured or empty — skip to analyze_commits
fi
```

Scan each sub-repo for uncommitted changes using node (always available — avoids undeclared
jq dependency). Write dirty repo names to a temp file so the list survives across
subsequent command executions:

```bash
# #5548: drop inherited repo-location vars (set inside git hooks) so cwd picks ROOT.
unset GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_OBJECT_DIRECTORY GIT_DIR GIT_WORK_TREE GIT_IMPLICIT_WORK_TREE GIT_GRAFT_FILE GIT_INDEX_FILE GIT_NO_REPLACE_OBJECTS GIT_REPLACE_REF_BASE GIT_PREFIX GIT_SHALLOW_FILE GIT_COMMON_DIR
ROOT=$(gsd_run query project-context --raw) || exit
DIRTY_FILE=$(mktemp)

node -e "
  const repos = JSON.parse(process.argv[1]);
  const { execFileSync } = require('child_process');
  const path = require('path');
  const fs = require('fs');
  const root = process.argv[2];
  // realpath parity with the pr-subrepo seam's validatePath: resolve $ROOT through
  // symlinks once so the containment check below compares real paths, not text.
  let realRoot;
  try { realRoot = fs.realpathSync(root); } catch (_) { realRoot = path.resolve(root); }
  // safe.bareRepository makes git answer from a .git entry or not at all.
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'safe.bareRepository=explicit', ...args],
                                             { encoding: 'utf8', timeout: 10_000 });
  // Why a folder is not listed, or null. A repository of its own has a .git entry (a file, or a folder
  // that holds HEAD), and git answers 'true' (inside a work tree) with an empty prefix.
  // pr-subrepo makes the full check (probeOwnRepository) before it writes.
  const whySkipped = (dir) => {
    const notOwn = 'not a git repository of its own';
    const unreadable = 'git cannot read its repository';
    try {
      const dotGit = path.join(dir, '.git');
      if (!fs.statSync(dotGit).isFile()) fs.lstatSync(path.join(dotGit, 'HEAD'));
    } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? notOwn : unreadable; }
    try {
      return git(dir, 'rev-parse', '--is-inside-work-tree', '--show-prefix') === 'true\n\n' ? null : notOwn;
    } catch (_) { return unreadable; }
  };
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
    const why = whySkipped(resolved);
    if (why) {
      console.error('Skipping sub-repo (' + why + '): ' + r);
      continue;
    }
    try {
      const res = git(resolved, 'status', '--porcelain');
      // Exclude untracked-only repos: seam filters ?? lines, so detection must match.
      const tracked = res.split('\n').filter(l => l.length > 0 && !l.startsWith('??'));
      if (tracked.length > 0) out.push(r);
    } catch (_) { console.error('Skipping sub-repo (git status failed): ' + r); }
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
colliding with the root `PR_BRANCH` that `create_pr_branch` creates later.
Set `REPO_REL` to this sub-repo's path, single-quoted (each `'` written `'\''`), in each block below that reads it:

```bash
# Replace path separators to make the name safe as a branch component
REPO_SAFE="${REPO_REL//\//-}"
SUB_BRANCH="${CURRENT_BRANCH}-${REPO_SAFE}-pr"
COMMIT_MSG="fix(${REPO_REL}): sync uncommitted changes for PR"

RESULT=$(gsd_run query pr-subrepo "$COMMIT_MSG" \
  --repo "$REPO_REL" \
  --branch "$SUB_BRANCH") && SUBREPO_EXIT=0 || SUBREPO_EXIT=$?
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
  # Drop inherited repo-location vars (set inside git hooks), so git reads that path.
  unset GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_OBJECT_DIRECTORY GIT_DIR GIT_WORK_TREE GIT_IMPLICIT_WORK_TREE GIT_GRAFT_FILE GIT_INDEX_FILE GIT_NO_REPLACE_OBJECTS GIT_REPLACE_REF_BASE GIT_PREFIX GIT_SHALLOW_FILE GIT_COMMON_DIR
  SUB_REPO_DIR=$(node -e "
    const fs = require('fs'), path = require('path');
    try {
      const realRoot = fs.realpathSync(process.argv[1]);
      const resolved = fs.realpathSync(path.resolve(realRoot, process.argv[2]));
      if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) process.exit(1);
      const dotGit = path.join(resolved, '.git'); // a repository of its own, as in the dirty scan above
      if (!fs.statSync(dotGit).isFile()) fs.lstatSync(path.join(dotGit, 'HEAD'));
      const answer = require('child_process').execFileSync('git',
        ['-C', resolved, '-c', 'safe.bareRepository=explicit', 'rev-parse', '--is-inside-work-tree', '--show-prefix'], { encoding: 'utf8' });
      if (answer !== 'true\n\n') process.exit(1);
      process.stdout.write(resolved);
    } catch (_) { process.exit(1); }
  " "$ROOT" "$REPO_REL" 2>/dev/null)

  if [ -z "$SUB_REPO_DIR" ]; then
    echo "Refusing sub-repo path (unsafe, or not a git repository of its own): $REPO_REL" >&2
    SUB_TARGET="$PR_BASE"
  else
    # Resolve base branch: use $PR_BASE if it exists in sub-repo, else fall back to
    # the sub-repo's own default branch
    if git -C "$SUB_REPO_DIR" -c safe.bareRepository=explicit ls-remote --exit-code --heads origin "$PR_BASE" \
         > /dev/null 2>&1; then
      SUB_TARGET="$PR_BASE"
    else
      SUB_TARGET=$(git -C "$SUB_REPO_DIR" -c safe.bareRepository=explicit remote show origin 2>/dev/null \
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
# Get all commits ahead of target
git log --oneline "$TARGET".."$CURRENT_BRANCH" --no-merges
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
TRANSIENT_DIRS="phases quick research threads todos debug seeds codebase ui-reviews tmp"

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
  # any other empty FILTER_PATHS entry. A glob loop with `printf` per name: a
  # slug containing a space stays one entry, with no word splitting (ShellCheck
  # SC2044) — the class of bug #4109 already fixed once in this file. An
  # unreadable `.planning/milestones/` gives no match, the unsafe direction:
  # those paths are left unfiltered rather than aborting. Accepted here because
  # `$FORBIDDEN_RE` still asserts their absence downstream in `verify`,
  # catching what this step misses. Only a real directory is printed: `-d` drops
  # the pattern left literal where neither `shopt` nor `setopt` exists, and `-L`
  # skips a link. `dotglob` takes in a slug that starts with a dot.
  if [ -z "${PROJECT_ROOT:-}" ]; then
    echo "PROJECT_ROOT is not set: on the feature branch (${CURRENT_BRANCH:-the one being filtered}), not the PR branch, run the detect_state block that resolves it, then repeat from analyze_commits with that value." >&2
    exit 1
  fi
  cd "$PROJECT_ROOT" || exit 1
  MILESTONE_PHASE_DIRS=$(shopt -s nullglob dotglob 2>/dev/null || setopt NULL_GLOB GLOB_DOTS; for d in .planning/milestones/*-phases/; do [ ! -d "$d" ] || [ -L "${d%/}" ] || printf '%s\n' "$d"; done)
  # Appended as its own LINE, and only when non-empty so no blank entry is
  # introduced. The separator is a literal newline inside the quotes — `$(...)`
  # has already stripped the trailing one off each side.
  if [ -n "$MILESTONE_PHASE_DIRS" ]; then
    FILTER_PATHS="${FILTER_PATHS}
${MILESTONE_PHASE_DIRS}"
  fi
fi
```

For each commit, check what it touches. Set `HASH` to its hash in this block:

```bash
# For each commit hash. Carry `$PROJECT_ROOT` from detect_state: as in verify, `.planning/`
# paths are read relative to it (#7151), and a path outside the project is non-planning.
if [ -z "${PROJECT_ROOT:-}" ] || [ ! -d "$PROJECT_ROOT" ]; then
  echo "PROJECT_ROOT is not set or cannot be entered: on the feature branch (${CURRENT_BRANCH:-the one being filtered}), not the PR branch, run the detect_state block that resolves it, then repeat from analyze_commits with that value." >&2
  exit 1
fi
case "${HASH:-}" in ''|*[!0-9a-fA-F]*) echo "ERROR: HASH is not a commit hash" >&2; exit 1 ;; esac
if ! ALL_FILES=$(git diff-tree --no-commit-id --name-only -r "$HASH") \
  || ! FILES=$(git -C "$PROJECT_ROOT" -c core.quotePath=false diff-tree --relative --no-commit-id --name-only -r "$HASH"); then
  echo "git could not read the commit '$HASH': see the error above." >&2
  exit 1
fi
STRUCTURAL=$(printf '%s\n' "$FILES" | grep -Ec "$STRUCTURAL_RE" || true)
PLANNING_COUNT=$(printf '%s\n' "$FILES" | grep -c "^\.planning/" || true)
NON_PLANNING=$(($(printf '%s\n' "$ALL_FILES" | grep -c "") - PLANNING_COUNT))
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
  the rest are transient and/or the "other" bucket, e.g. the GSD settings file and `intel/`) → INCLUDE in
  **default** mode (the transient-dir subset of the non-structural paths is filtered out by
  `create_pr_branch`'s universal per-commit filter exactly as for a mixed code+planning commit;
  any "other" non-structural, non-transient path — the GSD settings file, `intel/`, etc. — is simply
  preserved, same as default mode already does for such paths on any commit); **EXCLUDE** in
  strict mode
- **Transient-only planning commits**: `NON_PLANNING == 0` and `STRUCTURAL == 0` and
  `PLANNING_COUNT > 0` → EXCLUDE (both modes)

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
PR_BRANCH="${CURRENT_BRANCH}-pr"

# Create PR branch from target
git checkout -b "$PR_BRANCH" "$TARGET"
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

Set `INCLUDED_COMMITS` to the hashes classified INCLUDE in analyze_commits, oldest first, space-separated, and write that value into the block below.

```bash
if [ -z "${PROJECT_ROOT:-}" ] || ! cd "$PROJECT_ROOT"; then
  echo "PROJECT_ROOT is not set or cannot be entered: on the feature branch (${CURRENT_BRANCH:-the one being filtered}), not the PR branch, run the detect_state block that resolves it, then repeat from analyze_commits with that value." >&2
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
for HASH in $(printf '%s' "$INCLUDED_COMMITS"); do
  # A modify/delete conflict on a filtered path is EXPECTED and is resolved below — the
  # filtered path is absent from HEAD by construction. Do not treat it as a failure here.
  git cherry-pick --no-commit "$HASH" || true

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

  # #4606: a conflict on a "third bucket" path (`.planning/` — not `$FORBIDDEN_RE`
  # transient, not `$STRUCTURAL_RE` structural — the same bucket `verify`'s
  # `$OTHER` reports) is not a real conflict either, and needs its own
  # resolution distinct from the filter loop above. Such a path is never
  # per-commit replayed by classification — a commit touching ONLY a
  # third-bucket path is EXCLUDEd — so when a LATER included commit (structural
  # or code + that same path) reuses it, the diff's context can predate
  # whatever the PR branch actually has, and cherry-pick reports a genuine
  # content conflict on a path this command was never asked to filter.
  # `git checkout --theirs` resolves it correctly by construction: in a
  # cherry-pick's 3-way merge, "theirs" IS $HASH's own content for that path —
  # exactly the chained final value the path is owed, the same guarantee
  # `create_pr_branch` already gives structural files. A path $HASH deletes has
  # no "theirs" blob to check out, so fall back to accepting the deletion (the
  # `verify` step's `$PLANNING_DELETIONS` gate independently catches this if
  # `$TARGET` ever legitimately tracked that path).
  #
  # The deleted-by-$HASH case is checked explicitly with `git cat-file -e`
  # rather than inferred from `checkout --theirs` failing, so an unrelated
  # checkout failure (I/O, permissions, a stale index lock) can't be
  # misread as a deletion and silently `git rm`-ed — it falls through to the
  # unmerged-path halt below instead.
  #
  # The `git add` below restages a path already committed to $CURRENT_BRANCH's
  # own history onto the disposable $PR_BRANCH; not a commit_docs bypass
  # (#1783/#3585), which guards against staging .planning/ content that was
  # never committed at all.
  #
  # The unmerged list is snapshotted, then read one path PER LINE. `for P in
  # $(git diff --name-only --diff-filter=U)` would split it on IFS instead: a
  # third-bucket path containing a space (`.planning/My Notes.md`) becomes the
  # fragments `.planning/My` and `Notes.md`, neither of which names the real
  # conflicted file, so nothing is resolved and the run aborts with exactly the
  # #4606 failure this block exists to prevent. Same word-split class as #4109.
  # Snapshot-then-iterate (rather than piping) both keeps the list stable while
  # the body restages paths and keeps the body in THIS shell, not a subshell.
  # #7151: the list is relative to this directory, the project's, so its `.planning/`
  # paths read the same below the git root as at it.
  UNMERGED_PATHS=$(git -c core.quotePath=false diff --relative --name-only --diff-filter=U)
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

  # Anything still unmerged is a REAL conflict, outside the filter. Halt — do not
  # improvise a resolution and do not continue, which would drop the rest of the queue.
  # Unwind first: this loop runs in the user's own checkout, so exiting mid-sequence
  # would strand them on a half-built branch with cherry-pick state still live.
  # `diff.relative=false`: the whole repository, whatever the user's config says. Git older
  # than 2.28 ignores the setting, where it would reject the `--no-relative` option.
  if [ -n "$(git -c diff.relative=false diff --name-only --diff-filter=U)" ]; then
    echo "Conflict outside the .planning/ filter while picking $HASH:" >&2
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
      echo "Restored $CURRENT_BRANCH and removed the partial $PR_BRANCH." >&2
    else
      # Never claim a restore that did not happen — say exactly where they are.
      echo "Could not return to $CURRENT_BRANCH; you are still on $PR_BRANCH." >&2
      printf 'Run: git checkout %q -- && git branch -D %q\n' "$CURRENT_BRANCH" "$PR_BRANCH" >&2
    fi
    echo "Resolve the conflict against $TARGET, then re-run /gsd:pr-branch." >&2
    exit 1
  fi

  # Nothing left after filtering (possible when a pick's only surviving content was
  # planning state): clear the sequencer rather than failing on an empty commit.
  if git -c diff.relative=false diff --cached --quiet; then
    git cherry-pick --quit 2>/dev/null || true
    continue
  fi

  git commit -q -C "$HASH"
done
```

Return to original branch:
```bash
git checkout "$CURRENT_BRANCH" --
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
# The `.planning/` counts and `$OTHER` come from the project's own paths, relative to it
# (#7151); the file total and the deletion gate cover the whole repository. A git command
# that fails stops here: it must never read as a count of 0.
if [ -z "${PROJECT_ROOT:-}" ] || [ ! -d "$PROJECT_ROOT" ]; then
  echo "PROJECT_ROOT is not set or cannot be entered: run the detect_state block that resolves it on ${CURRENT_BRANCH:-the feature branch}, then repeat verify with that value." >&2
  exit 1
fi
for REF in "$TARGET" "$PR_BRANCH"; do
  if ! git rev-parse -q --verify "$REF^{commit}" >/dev/null; then
    echo "git cannot read the ref '$REF': check TARGET and PR_BRANCH, then repeat verify." >&2
    exit 1
  fi
done
if ! PROJECT_PATHS=$(git -C "$PROJECT_ROOT" -c core.quotePath=false diff --relative --name-only "$TARGET".."$PR_BRANCH") \
  || ! DIFF_PATHS=$(git -c diff.relative=false diff --name-only "$TARGET".."$PR_BRANCH") \
  || ! DIFF_STATUS=$(git -c diff.relative=false diff --name-status --no-renames "$TARGET".."$PR_BRANCH"); then
  echo "git could not diff $TARGET..$PR_BRANCH: see the error above." >&2
  exit 1
fi
FORBIDDEN=$(echo "$PROJECT_PATHS" | grep -Ec "$FORBIDDEN_RE" || true)
PLANNING_TOTAL=$(echo "$PROJECT_PATHS" | grep -c "^\.planning/" || true)
ALLOWED=$((PLANNING_TOTAL - FORBIDDEN))
TOTAL_FILES=$(echo "$DIFF_PATHS" | grep -c . || true)
PR_COMMITS=$(git rev-list --count "$TARGET".."$PR_BRANCH")

# #3679: a DELETED planning path is never legitimate — this workflow only ever
# excludes content a cherry-picked commit ADDED; pre-existing target-tracked
# planning files must survive byte-identical. Name-only counting cannot see
# status (a deleted structural/allowed path verifies clean there), so gate on
# deletions explicitly, across every planning category.
PLANNING_DELETIONS=$(printf '%s\n' "$DIFF_STATUS" | grep "^D" | grep -c "\.planning/" || true)

# Default mode preserves anything under .planning/ that is neither transient nor
# structural — the settings file, intel/, workstreams/. That is deliberate and unchanged, but it
# must not be silent: report it so the user can choose strict mode knowingly.
OTHER=$(echo "$PROJECT_PATHS" | grep "^\.planning/" | grep -Ev "$FORBIDDEN_RE" | grep -Ev "$STRUCTURAL_RE" || true)
```

`$FORBIDDEN` is the pass/fail number — it must be `0`. A non-zero value means the filter
did not do what this mode promised; report it and do not tell the user to push.

`$PLANNING_DELETIONS` is a second hard gate (#3679) — it must also be `0`. A non-zero
value means the PR branch would DELETE planning files the target branch tracks
(`git -c diff.relative=false diff --name-status --no-renames "$TARGET".."$PR_BRANCH" | grep "^D" | grep "\.planning/"` lists
them). That is data loss, not filtering — report it, do not tell the user to push, and
rebuild the branch.

A branch name can hold an apostrophe. Print the three values of the next steps with shell
quoting, and copy them as printed into `{PUSH_REF}`, `{HEAD_ARG}` and `{BASE_ARG}`. Carry
`$PR_BASE` from `detect_state` into this block:
```bash
CURRENT_BRANCH=$(git branch --show-current)
[ -n "$CURRENT_BRANCH" ] && [ -n "${PR_BASE:-}" ] \
  || { echo "ERROR: no current branch or no PR_BASE: run this on the feature branch" >&2; exit 1; }
PR_BRANCH="${CURRENT_BRANCH}-pr"
printf 'PUSH_REF=%q\nHEAD_ARG=%q\nBASE_ARG=%q\n' "refs/heads/${PR_BRANCH}" "${PR_BRANCH}" "${PR_BASE}"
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
  git push origin {PUSH_REF}
  gh pr create --base {BASE_ARG} --head {HEAD_ARG}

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
