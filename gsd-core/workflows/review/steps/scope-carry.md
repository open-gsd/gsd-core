# Scoped-run carry and append (#4863)

Read by `review.md` step `write_reviews` when `.review-scope.json`'s `scope` is not `full` or cannot be read.
Run the section the calling gate names, at the point the gate sits. "The commit" is the `docs: cross-AI review`
commit of `REVIEWS.md` at the end of `write_reviews`.

## Carry (before REVIEWS.md is written)

Carry the previous review forward when this run is scoped (#4863). A scoped run reviews only some
of the phase's plans, so rewriting `REVIEWS.md` from this cycle alone would delete the findings
recorded for every plan outside the selection. `review-scope carry` turns the current file into one
marked prior-review block: this cycle's predecessor first, then the older cycles it carried, each
verbatim. An unreadable scope stops the run here, before anything is written.

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
RUN_DIR="{run_dir}"   # from gather_context
REVIEWS_FILE=$(cat "${RUN_DIR}/.reviews-file" 2>/dev/null)   # read back as data (scope-select.md)
PHASE_DIR=$(cat "${RUN_DIR}/.phase-dir" 2>/dev/null)
PRIOR_BLOCK="${RUN_DIR}/.prior-review-block.md"
REVIEW_SCOPE=$(node -e 'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).scope;if(typeof s==="string")process.stdout.write(s)}catch(e){}' "${RUN_DIR}/.review-scope.json" 2>/dev/null || true)
: > "$PRIOR_BLOCK"
if [ -z "$REVIEWS_FILE" ] || [ -z "$PHASE_DIR" ]; then
  rm -f "$PRIOR_BLOCK"
  echo "REVIEW_SCOPE_CARRY_FAILED: the REVIEWS.md name was not saved by the plan selection; REVIEWS.md was not written." >&2
  false
elif [ -z "$REVIEW_SCOPE" ]; then
  rm -f "$PRIOR_BLOCK"
  echo "REVIEW_SCOPE_CARRY_FAILED: cannot read the review scope from ${RUN_DIR}/.review-scope.json; REVIEWS.md was not written." >&2
  false
elif [ "$REVIEW_SCOPE" != full ] && [ -e "$REVIEWS_FILE" ] && ! gsd_run review-scope carry --phase-dir "$PHASE_DIR" --reviews-file "$REVIEWS_FILE" --raw > "$PRIOR_BLOCK"; then
  rm -f "$PRIOR_BLOCK"
  echo "REVIEW_SCOPE_CARRY_FAILED: the previous REVIEWS.md could not be carried forward (reason above); REVIEWS.md was not written, so its findings are intact." >&2
  false
fi
```

**If this block prints `REVIEW_SCOPE_CARRY_FAILED`, do NOT write `REVIEWS.md` and do NOT run the
commit.** Relay the error verbatim and keep the run directory, as for a total lane failure:
overwriting the file now would lose the earlier findings the carry exists to keep.

## Append (after REVIEWS.md is written, before the commit)

**Write no prior-review section yourself (#4863).** After `REVIEWS.md` is written, this block
appends `{run_dir}/.prior-review-block.md` to it when that file is non-empty, so the carried findings
never pass through a rewrite. `review-scope append` refuses when the block file is missing (the carry
step did not run or failed), when `REVIEWS.md` already ends in a carried prior-review section, holds
another prior-review marker line outside a code block, or ends inside an unclosed code block, and when
the result would not read back with exactly the carried entries; on a refusal the file is unchanged. A phase with
no earlier review leaves the block file empty: the block then appends nothing but still runs the marker and
code-block checks, so no `REVIEWS.md` is committed with a section the next scoped run would read as carried cycles.

```bash
RUN_DIR="{run_dir}"   # from gather_context
REVIEWS_FILE=$(cat "${RUN_DIR}/.reviews-file" 2>/dev/null)   # read back as data (scope-select.md)
PHASE_DIR=$(cat "${RUN_DIR}/.phase-dir" 2>/dev/null)
PRIOR_BLOCK="${RUN_DIR}/.prior-review-block.md"
if [ -z "$REVIEWS_FILE" ] || [ -z "$PHASE_DIR" ]; then
  echo "REVIEW_SCOPE_CARRY_FAILED: the REVIEWS.md name was not saved by the plan selection; nothing was appended." >&2
  false
elif ! gsd_run review-scope append --phase-dir "$PHASE_DIR" --reviews-file "$REVIEWS_FILE" --block-file "$PRIOR_BLOCK"; then
  echo "REVIEW_SCOPE_CARRY_FAILED: the carried prior-review block was not appended to REVIEWS.md (reason above); the file is unchanged." >&2
  false
fi
```

**If this block prints `REVIEW_SCOPE_CARRY_FAILED`, do NOT run the commit.** Act on the reason
printed above it:
- `REVIEWS.md` already ends in a carried prior-review section: rewrite `REVIEWS.md` from this cycle's
  reviews alone (no `## Prior Review Cycles` section, nothing copied from the old file), then run this
  block once.
- a prior-review marker line outside a code block, or an unclosed code block: fix only that in the file
  you just wrote (put a quoted marker inside a code block or inline backticks; close the open code
  block), then run this block again.
- `REVIEWS.md` is missing: write the file from this cycle's reviews, then run this block again.
- anything else (the block file is missing because the carry step failed, the result would not read
  back with exactly the carried entries, a file cannot be read or written): relay the error verbatim,
  do not edit `REVIEWS.md` further, and keep the run directory.
