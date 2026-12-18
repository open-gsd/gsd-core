# Plan selection (#4863)

Read by `review.md` step `gather_context` on every run, right after its argument-parsing block; `{run_dir}`
is the run directory that block created.

Select the plans this run reviews. `review-scope select` reads only `--plans`, `--gaps` and
`--unexecuted` from the arguments and writes the selection to `{run_dir}/.review-scope.json`:
`scope` (`full`, `plans`, `gaps`, `unexecuted` or `gaps+unexecuted`), `total` (live plans in the
phase), `plans` (the selected plans in phase order, each with `id`, `file`, absolute `path`, `rel` (the repo-relative POSIX path a prompt shows),
`gap_closure`, `executed`) and `excluded` (each skipped plan's `id` and `reason`). The candidate set
is the phase's live plans: root `*-PLAN.md` files and nested `plans/PLAN-NN.md` files, minus plans
marked superseded.

Paths from init and the review arguments reach the shell as data. The init JSON that `gather_context`
saved is read back here into small files in the run directory (`.phase-dir`, `.reviews-file`, `.phase-num`);
every later block reads those files, so no path from init is ever pasted into shell text.

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
RUN_DIR="{run_dir}"     # from the block above
node -e 'const fs=require("fs"),i=(()=>{try{return JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch(e){return null}})(),ph=(()=>{try{return JSON.stringify(fs.readFileSync(process.argv[2]+"/.phase-arg","utf8").slice(0,64))}catch(e){return "\"\""}})(),no=(m)=>{process.stderr.write("REVIEW_SCOPE_REFUSED: "+m+" No reviewer was dispatched.\n");process.exit(1)},ok=(v)=>typeof v==="string"&&v!==""&&!/[\u0000-\u001f\u007f]/.test(v);if(!i||typeof i!=="object")no("init.review returned no phase data (it failed, or --phase names no phase): check the --phase value and the init error above.");if(i.phase_dir==null||i.phase_dir==="")no("no phase directory exists for phase "+ph+" (an empty value means the current phase): check the --phase value.");if(!ok(i.phase_dir)||!ok(i.padded_phase)||!ok(i.phase_number))no("the phase directory or number from init is empty or holds a control character.");const w=(n,v)=>fs.writeFileSync(process.argv[2]+"/."+n,v);w("phase-dir",i.phase_dir);w("reviews-file",i.phase_dir+"/"+i.padded_phase+"-REVIEWS.md");w("phase-num",i.phase_number)' "${RUN_DIR}/.init.json" "$RUN_DIR" || exit 1
PHASE_DIR=$(cat "${RUN_DIR}/.phase-dir")
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_ARGS=$(printf '%s' "$GSD_ARGS" | tr '\t\r\n' '   ')
# Split the argument string into words with globbing off, so a `*` stays a literal word under bash
# and zsh alike (bash globs an unquoted command substitution; zsh does not).
set -o noglob
# shellcheck disable=SC2046 # splitting the argument string into words is the point; globbing is off
set -- $(printf '%s' "$GSD_ARGS")
set +o noglob
if ! gsd_run review-scope select --phase-dir "$PHASE_DIR" --raw -- "$@" > "${RUN_DIR}/.review-scope.json"; then
  rm -f "${RUN_DIR}/.review-scope.json"
  echo "REVIEW_SCOPE_REFUSED: the plan selection above cannot be honored; no reviewer was dispatched. Fix the --plans/--gaps/--unexecuted arguments and run again." >&2
  false
else
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const ids=s.plans.map((p)=>p.id);process.stdout.write("REVIEW_SCOPE: "+s.scope+", "+ids.length+" of "+s.total+" plans: "+(ids.join(", ")||"(none)")+"\n")' "${RUN_DIR}/.review-scope.json"
fi
```

**If this block prints `REVIEW_SCOPE_REFUSED`, stop the run here.** Relay the error above it
verbatim (it lists the valid plan ids) and do not continue to `build_prompt`: a review of a
different set of plans than the user named is not a review of what was asked for. A phase with no
plans at all and no scope flag is not refused: it continues as before, with no plan content and a
manifest that reads `Total plans in this review: 0`.
