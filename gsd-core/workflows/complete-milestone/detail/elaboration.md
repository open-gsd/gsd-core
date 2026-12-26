# complete-milestone.md — deferred elaboration

Read in full when `workflow.compact_content` is `false` (the default) — see
`gsd-core/references/compact-content-gate.md` for the check and resolution rule this
spine defers to. Each `§` below is the full text the spine condenses at the point it
names.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

## § 1 — pre_close_artifact_audit: the [A] Acknowledge branch

If user chooses [A] (Acknowledge):
1. Re-run `: "${GSD_WS?}"; gsd_run query audit-open --json ${GSD_WS:+--ws=${GSD_WS##* }}` to get structured data.
2. Acknowledge every open item through the `audit-open acknowledge` CLI writer — this is what actually suppresses each item starting at the NEXT `audit-open` scan; the STATE.md table in step 3 is a disclosure record only, it is no longer the suppression mechanism. Every acknowledge call's exit status is accumulated (`ACK_FAILURES`); the step HALTS before closing if any failed — a refusal (`unsupported_heading_shape`, `ambiguous`, `not_found`, missing file, etc.) must never be silently discarded and let the close proceed as if everything were suppressed. When the block halts, the rows it printed are still written to STATE.md first (step 3), because a later audit does not list those items again. `AUDIT_JSON` uses the same `@file:` large-payload sentinel handling `INIT_MANAGER` uses in `verify_readiness` below — `io.output` swaps any JSON payload over 50000 chars for a `@file:<path>` marker, and feeding that literal string to `jq` would silently make every loop body below iterate zero times:
   ```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
   if ! command -v jq >/dev/null 2>&1; then
     echo "ERROR: jq is missing — install it. HALTING before any acknowledge call." >&2
     exit 1
   fi
   : "${GSD_WS?}"
   AUDIT_JSON=$(gsd_run query audit-open --json ${GSD_WS:+--ws=${GSD_WS##* }}) || { echo "audit-open failed — see the error above." >&2; exit 1; }
   if [[ "$AUDIT_JSON" == @file:* ]]; then AUDIT_JSON=$(cat "${AUDIT_JSON#@file:}"); fi
   if ! printf '%s' "$AUDIT_JSON" | jq -es 'length == 1 and (.[0].items as $items | all("debug_sessions", "quick_tasks", "threads", "seeds", "todos", "uat_gaps", "verification_gaps", "context_questions", "deferred_items"; $items[.] | type == "array"))' >/dev/null 2>&1; then
     echo "ERROR: the audit failed or is not the expected JSON — HALTING before any acknowledge call." >&2
     exit 1
   fi
   MILESTONE_VERSION="v[X.Y]"   # already known from ROADMAP.md's active milestone header — the same identifier `milestone.complete` uses in the archive_milestone step

   # `jq -r` without the CR that a native Windows jq.exe puts at each line end.
   jq_r() ( set -o pipefail; jq -r "$@" | tr -d '\r' )

   ACK_FAILURES=0
   ACK_FAILURE_LOG=""
   record_ack_failure() {
     ACK_FAILURES=$((ACK_FAILURES + 1))
     ACK_FAILURE_LOG="${ACK_FAILURE_LOG}
   - $1"
   }
   # One line per ACCEPTED call: the category and the whole item (one-line JSON).
   ACCEPTED=""
   record_ack() {
     ACCEPTED="${ACCEPTED}{\"category\":\"$1\",\"item\":$2}
"
   }
   # record_call <exit status> <category> <item JSON> <label for the failure log>
   record_call() {
     if [ "$1" -eq 0 ]; then record_ack "$2" "$3"; else record_ack_failure "$4"; fi
   }

   # debug_sessions / threads (--slug)
   # NOTE: `< <(...)` process substitution, not `... | while`, so the loop
   # runs in THIS shell — a `| while` pipeline puts the loop in a subshell
   # and any ACK_FAILURES/ACK_FAILURE_LOG update inside it is lost the
   # moment the pipeline exits.
   for cat in debug_sessions threads; do
     while IFS= read -r item; do
       [ -z "$item" ] && continue
       slug=$(printf '%s' "$item" | jq_r '.slug')
       if [ -z "$slug" ]; then record_ack_failure "$cat: no slug could be read from $item"; continue; fi
       rc=0; gsd_run query audit-open acknowledge --category "$cat" --milestone "$MILESTONE_VERSION" --slug "$slug" ${GSD_WS:+--ws=${GSD_WS##* }} || rc=$?
       record_call "$rc" "$cat" "$item" "$cat slug=$slug"
     done < <(printf '%s' "$AUDIT_JSON" | jq -c --arg cat "$cat" '.items[$cat][] | select(.scan_error | not)')
   done

   # seeds (--seed-id)
   while IFS= read -r item; do
     [ -z "$item" ] && continue
     seed_id=$(printf '%s' "$item" | jq_r '.seed_id')
     if [ -z "$seed_id" ]; then record_ack_failure "seeds: no seed_id could be read from $item"; continue; fi
     rc=0; gsd_run query audit-open acknowledge --category seeds --milestone "$MILESTONE_VERSION" --seed-id "$seed_id" ${GSD_WS:+--ws=${GSD_WS##* }} || rc=$?
     record_call "$rc" seeds "$item" "seeds seed_id=$seed_id"
   done < <(printf '%s' "$AUDIT_JSON" | jq -c '.items.seeds[] | select(.scan_error | not)')

   # todos (--filename) — the scanner caps its list to 5 entries per scan
   # (remainder items carry `_remainder_count`, no `filename`, and are skipped)
   while IFS= read -r item; do
     [ -z "$item" ] && continue
     filename=$(printf '%s' "$item" | jq_r '.filename')
     if [ -z "$filename" ]; then record_ack_failure "todos: no filename could be read from $item"; continue; fi
     rc=0; gsd_run query audit-open acknowledge --category todos --milestone "$MILESTONE_VERSION" --filename "$filename" ${GSD_WS:+--ws=${GSD_WS##* }} || rc=$?
     record_call "$rc" todos "$item" "todos filename=$filename"
   done < <(printf '%s' "$AUDIT_JSON" | jq -c '.items.todos[] | select((.scan_error or ._remainder_count) | not)')

   # quick_tasks (--dir) — the scanner's `slug` strips a leading
   # YYYYMMDD-/YYYY-MM-DD- date prefix for display; `--dir` needs the
   # ORIGINAL quick/<dir>/ directory name, so reconstruct it from `date`+`slug`.
   while IFS= read -r item; do
     [ -z "$item" ] && continue
     dir=$(printf '%s' "$item" | jq_r 'if .date != "" then "\(.date)-\(.slug)" else .slug end')
     if [ -z "$dir" ]; then record_ack_failure "quick_tasks: no dir could be read from $item"; continue; fi
     rc=0; gsd_run query audit-open acknowledge --category quick_tasks --milestone "$MILESTONE_VERSION" --dir "$dir" ${GSD_WS:+--ws=${GSD_WS##* }} || rc=$?
     record_call "$rc" quick_tasks "$item" "quick_tasks dir=$dir"
   done < <(printf '%s' "$AUDIT_JSON" | jq -c '.items.quick_tasks[] | select(.scan_error | not)')

   # uat_gaps / verification_gaps / context_questions — phase-scoped
   # (--phase --file [--archived-milestone] when the item was found in an archived phase)
   for cat in uat_gaps verification_gaps context_questions; do
     while IFS= read -r item; do
       [ -z "$item" ] && continue
       phase=$(printf '%s' "$item" | jq_r '.phase')
       file=$(printf '%s' "$item" | jq_r '.file')
       archived=$(printf '%s' "$item" | jq_r '.archived_milestone // empty')
       rc=0
       if [ -n "$archived" ]; then
         gsd_run query audit-open acknowledge --category "$cat" --milestone "$MILESTONE_VERSION" --phase "$phase" --file "$file" --archived-milestone "$archived" ${GSD_WS:+--ws=${GSD_WS##* }} || rc=$?
       else
         gsd_run query audit-open acknowledge --category "$cat" --milestone "$MILESTONE_VERSION" --phase "$phase" --file "$file" ${GSD_WS:+--ws=${GSD_WS##* }} || rc=$?
       fi
       record_call "$rc" "$cat" "$item" "$cat phase=$phase file=$file${archived:+ archived-milestone=$archived}"
     done < <(printf '%s' "$AUDIT_JSON" | jq -c --arg cat "$cat" '.items[$cat][] | select(.scan_error | not)')
   done

   # deferred_items — same phase-scoped identification, plus --text (the
   # exact bullet the audit read, which uniquely identifies the entry)
   while IFS= read -r item; do
     [ -z "$item" ] && continue
     phase=$(printf '%s' "$item" | jq_r '.phase')
     file=$(printf '%s' "$item" | jq_r '.file')
     # A shell drops a NUL byte or cuts the argument there, and then names another entry.
     text=$(printf '%s' "$item" | jq_r '.text | if explode | index(0) then "" else . end')
     if [ -z "$text" ]; then record_ack_failure "deferred_items: the text is empty or holds a NUL byte: $item"; continue; fi
     archived=$(printf '%s' "$item" | jq_r '.archived_milestone // empty')
     rc=0
     if [ -n "$archived" ]; then
       gsd_run query audit-open acknowledge --category deferred_items --milestone "$MILESTONE_VERSION" --phase "$phase" --file "$file" --text "$text" --archived-milestone "$archived" ${GSD_WS:+--ws=${GSD_WS##* }} || rc=$?
     else
       gsd_run query audit-open acknowledge --category deferred_items --milestone "$MILESTONE_VERSION" --phase "$phase" --file "$file" --text "$text" ${GSD_WS:+--ws=${GSD_WS##* }} || rc=$?
     fi
     record_call "$rc" deferred_items "$item" "deferred_items phase=$phase file=$file${archived:+ archived-milestone=$archived}"
   done < <(printf '%s' "$AUDIT_JSON" | jq -c '.items.deferred_items[] | select(.scan_error | not)')

   # One finished STATE.md row per accepted call, in the order of the calls.
   # `cell` escapes as escapeCell (src/markdown-table.cts) does: line breaks
   # and control characters except TAB to spaces, then `\`, then `|`, then
   # trim. The newline first: the acknowledge output ends without one.
   # `$b` is one backslash: Git Bash started by Node halves a doubled one.
   printf '\n'
   if ! ( set -o pipefail; printf '%s' "$ACCEPTED" | jq -r --arg date "$(date +%F)" --arg milestone "$MILESTONE_VERSION" '
     def cell: ([92] | implode) as $b | tostring | gsub("\r?\n+"; " ") | gsub("(?!\t)[[:cntrl:]\u2028\u2029]"; " ") | split($b) | join($b + $b) | split("|") | join($b + "|") | gsub("^[[:space:]]+|[[:space:]]+$"; "");
     def row($category; $item; $status): "| \($category) | \($item | cell) | \($status | cell) | \($date) | \($milestone | cell) |";
     .category as $c | .item |
     if $c == "seeds" then row($c; .seed_id; .status)
     elif $c == "todos" then row($c; .filename; "(presence-only)")
     elif $c == "uat_gaps" or $c == "verification_gaps" then row($c; "\(.phase)/\(.file)"; .status)
     elif $c == "context_questions" then row($c; "\(.phase)/\(.file)"; "\(.question_count) questions")
     elif $c == "deferred_items" then row($c; "\(.phase)/\(.file): \(.text)"; "acknowledged")
     else row($c; .slug; .status) end
   ' | tr -d '\r' ); then
     echo "ERROR: the rows could not be printed — HALTING. These calls were accepted and are not listed again:" >&2
     printf '%s\n' "$ACCEPTED" "$ACK_FAILURE_LOG" >&2
     exit 1
   fi

   if [ "$ACK_FAILURES" -gt 0 ]; then
     echo "ERROR: $ACK_FAILURES acknowledge call(s) failed — HALTING before milestone close. Write the rows printed above to STATE.md first (step 3). Resolve each listed item manually (e.g. edit the file directly for unsupported_heading_shape/ambiguous, or re-run the audit if a --text/--file target has since changed) and re-run /gsd:complete-milestone:" >&2
     printf '%s\n' "$ACK_FAILURE_LOG" >&2
     exit 1
   fi
   ```
   `todos` is the only category the scanner caps (5 entries per scan, with a remainder count for the rest). Run the block again while `: "${GSD_WS?}"; gsd_run query audit-open --json ${GSD_WS:+--ws=${GSD_WS##* }}` still lists a `todos` item with a `filename`; keep the rows of every pass. In every pass the rows are written to STATE.md (step 3) before the next one.
3. Write the rows the block printed (the lines beginning `| `) to STATE.md under `## Deferred Items`, also when the block halted, exactly as printed: do not retype, unescape or re-escape them. Append to the existing table (creating the section if absent) rather than overwriting it, preserving rows recorded at earlier milestone closes. The columns:
   ```markdown
   ## Deferred Items

   Items acknowledged and deferred at milestone close, most recent first:

   | Category | Item | Status | Deferred At | Milestone |
   |----------|------|--------|-------------|-----------|
   | debug_sessions | {slug} | {status} | {date} | {milestone} |
   | quick_tasks | {slug} | {status} | {date} | {milestone} |
   | threads | {slug} | {status} | {date} | {milestone} |
   | seeds | {seed_id} | {status} | {date} | {milestone} |
   | todos | {filename} | (presence-only) | {date} | {milestone} |
   | uat_gaps | {phase}/{file} | {status} | {date} | {milestone} |
   | verification_gaps | {phase}/{file} | {status} | {date} | {milestone} |
   | context_questions | {phase}/{file} | {question_count} questions | {date} | {milestone} |
   | deferred_items | {phase}/{file}: {text} | acknowledged | {date} | {milestone} |
   ```
   One row per accepted call in step 2. Never inject raw file content into STATE.md.
4. Set `closeout_type=override_closeout` and record in the MILESTONES.md entry: `Known verification overrides: {N} newly acknowledged, {M} carried forward from a prior close (see STATE.md Deferred Items)` — `{N}` is the number of rows written to STATE.md for this close, over all passes, also those before a halt, and `{M}` is `acknowledged.total` of the LAST audit minus `{N}`, never below 0.
5. Proceed with milestone close.

Acknowledging is verdict-preserving and self-invalidating: it never rewrites the artifact's own `status:` field (except `deferred_items`, whose entry has no other meaning for that field), and the suppression it grants lapses automatically the moment the artifact's observed state changes again — a reopened debug session, an edited UAT gap, a re-triggered seed, etc. resurfaces on its own at the next audit and must be acknowledged again.

If output shows all clear (no open items) and this close wrote no row before a halt (otherwise follow step 4): set `closeout_type=verified_closeout`. If the audit JSON's `acknowledged.total` is `0`, print `All artifact types clear.` and proceed. Otherwise the close is clean only because `{acknowledged.total}` item(s) acknowledged at an earlier milestone close are still being suppressed, not because everything was fixed this time — print `All artifact types clear ({acknowledged.total} previously acknowledged item(s) still suppressed — see STATE.md Deferred Items).` and record `Known verification overrides: 0 newly acknowledged, {acknowledged.total} carried forward from a prior close (see STATE.md Deferred Items)` in the MILESTONES.md entry before proceeding.

(The SECURITY note on audit JSON provenance and STATE.md sanitization is stated in the spine, not repeated here.)

## § 2 — handle_branches

Check branching strategy and offer merge options.

Use `init milestone-op` for context, or load the values directly:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p') # Read-loaded file: write the command's original argument string in place of $GSD_ARGS
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
INIT=$(gsd_run query init.execute-phase ${GSD_WS:+--ws=${GSD_WS##* }} "1")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
INIT_CM=$(gsd_run query init.complete-milestone ${GSD_WS:+--ws=${GSD_WS##* }})
if [[ "$INIT_CM" == @file:* ]]; then INIT_CM=$(cat "${INIT_CM#@file:}"); fi
```

Extract `branching_strategy` as `BRANCHING_STRATEGY`, `phase_branch_template` as `PHASE_BRANCH_TEMPLATE`, `milestone_branch_template` as `MILESTONE_BRANCH_TEMPLATE`, and `commit_docs` as `COMMIT_DOCS` from init JSON. Extract `git_create_tag` and `section_manifest` from `INIT_CM` (used by the `git_tag` step below).

Set `BASE_BRANCH` to the base branch the spine has resolved by this point (via the shared `git.base-branch` resolver) — the branch options below use it as-is. Shell variables do not survive between blocks: write these values into each block that reads them.

**If "none":** Skip to git_tag.

**For "phase" strategy:**

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
BRANCH_PREFIX=$(gsd_run query init.execute-phase ${GSD_WS:+--ws=${GSD_WS##* }} "1" --pick phase_branch_template | sed 's/{.*//')
[ -n "$BRANCH_PREFIX" ] || { echo "ERROR: empty branch prefix; it would match every branch" >&2; exit 1; }
PHASE_BRANCHES=$(git branch --list "${BRANCH_PREFIX}*" 2>/dev/null | sed 's/^\*//' | tr -d ' ')
```

**For "milestone" strategy:**

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
BRANCH_PREFIX=$(gsd_run query init.execute-phase ${GSD_WS:+--ws=${GSD_WS##* }} "1" --pick milestone_branch_template | sed 's/{.*//')
[ -n "$BRANCH_PREFIX" ] || { echo "ERROR: empty branch prefix; it would match every branch" >&2; exit 1; }
MILESTONE_BRANCH=$(git branch --list "${BRANCH_PREFIX}*" 2>/dev/null | sed 's/^\*//' | tr -d ' ' | head -1)
```

**If no branches found:** Skip to git_tag.

**If branches exist:**

```
## Git Branches Detected

Branching strategy: {phase/milestone}
Branches: {list}

Options:
1. **Merge to main** — Merge branch(es) to main
2. **Delete without merging** — Already merged or not needed
3. **Keep branches** — Leave for manual handling
```

AskUserQuestion with options: Squash merge (Recommended), Merge with history, Delete without merging, Keep branches.

**Squash merge:**

```bash
CURRENT_BRANCH=$(git branch --show-current)
git checkout ${BASE_BRANCH}

if [ "$BRANCHING_STRATEGY" = "phase" ]; then
  # Rewrapped through unquoted command substitution (gsd-core#4109): a bare
  # `$VAR` word-splits under bash but not zsh, collapsing every element onto
  # one iteration there.
  for branch in $(printf '%s' "$PHASE_BRANCHES"); do
    git merge --squash "$branch"
    # Strip .planning/ from staging if commit_docs is false
    if [ "$COMMIT_DOCS" = "false" ]; then
      git reset HEAD .planning/ 2>/dev/null || true
    fi
    git commit -m "feat: $branch for v[X.Y]"  # gsd-scan-ignore: #5211 squash merge: the commit records the whole index by design
  done
fi

if [ "$BRANCHING_STRATEGY" = "milestone" ]; then
  git merge --squash "$MILESTONE_BRANCH"
  # Strip .planning/ from staging if commit_docs is false
  if [ "$COMMIT_DOCS" = "false" ]; then
    git reset HEAD .planning/ 2>/dev/null || true
  fi
  git commit -m "feat: $MILESTONE_BRANCH for v[X.Y]"  # gsd-scan-ignore: #5211 squash merge: the commit records the whole index by design
fi

git checkout "$CURRENT_BRANCH"
```

**Merge with history:**

```bash
CURRENT_BRANCH=$(git branch --show-current)
git checkout ${BASE_BRANCH}

if [ "$BRANCHING_STRATEGY" = "phase" ]; then
  # Rewrapped through unquoted command substitution (gsd-core#4109): a bare
  # `$VAR` word-splits under bash but not zsh, collapsing every element onto
  # one iteration there.
  for branch in $(printf '%s' "$PHASE_BRANCHES"); do
    git merge --no-ff --no-commit "$branch"
    # Strip .planning/ from staging if commit_docs is false
    if [ "$COMMIT_DOCS" = "false" ]; then
      git reset HEAD .planning/ 2>/dev/null || true
    fi
    git commit -m "Merge branch '$branch' for v[X.Y]"  # gsd-scan-ignore: #5211 merge commit: git refuses a partial commit mid-merge
  done
fi

if [ "$BRANCHING_STRATEGY" = "milestone" ]; then
  git merge --no-ff --no-commit "$MILESTONE_BRANCH"
  # Strip .planning/ from staging if commit_docs is false
  if [ "$COMMIT_DOCS" = "false" ]; then
    git reset HEAD .planning/ 2>/dev/null || true
  fi
  git commit -m "Merge branch '$MILESTONE_BRANCH' for v[X.Y]"  # gsd-scan-ignore: #5211 merge commit: git refuses a partial commit mid-merge
fi

git checkout "$CURRENT_BRANCH"
```

**Delete without merging:**

```bash
if [ "$BRANCHING_STRATEGY" = "phase" ]; then
  # Rewrapped through unquoted command substitution (gsd-core#4109): a bare
  # `$VAR` word-splits under bash but not zsh, collapsing every element onto
  # one iteration there.
  for branch in $(printf '%s' "$PHASE_BRANCHES"); do
    git branch -d "$branch" 2>/dev/null || git branch -D "$branch"
  done
fi

if [ "$BRANCHING_STRATEGY" = "milestone" ]; then
  git branch -d "$MILESTONE_BRANCH" 2>/dev/null || git branch -D "$MILESTONE_BRANCH"
fi
```

**Keep branches:** Report "Branches preserved for manual handling"
