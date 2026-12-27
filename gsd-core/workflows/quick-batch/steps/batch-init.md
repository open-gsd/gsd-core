**Step 2b: Create a new batch (only when `$RESUME_BATCH_ID` is empty)**

Skip this step entirely if `$RESUME_BATCH_ID` is set (resume-mode.md owns
that path instead).

From the caller: `quick_dir`, `RESEARCH_MODE`, `VALIDATE_MODE`, `GSD_WS`. Write their values into each block that reads them, the last three as Step 1 printed them (`GSD_WS` is empty for a root batch).

**The batch stores its modes and scope (#6532).** Every `--resume` of it uses them, so the create block below passes the modes this run uses to `create` (canonical order: `research`, then `validate`), which puts the batch in the workstream of `GSD_WS`, or in the root when that is empty. The block stops before it creates anything when one of the three is missing.

**Get the task list.** It has to lie in `.planning/`. `quick-batch create` reads
a relative path from there, so each block makes a path seen from the project root
absolute first, unless `.planning/` holds a file of that name.

Without a `--file <path>` or `--file=<path>` flag in `$ARGUMENTS` (those words
inside a list item are task text), the remaining, non-flag text IS the
inline task list (a bulleted/numbered list, ≥2 items — the same grammar
`parseTaskList` enforces). `quick-batch create` only accepts `--file`
(path-confined, same as `/gsd:quick-batch`'s own security posture), so first
make a file in the parent directory of `{quick_dir}` with this block:
```bash
TASK_FILE=$(mktemp "${quick_dir%/quick}/.quick-batch-task-list-XXXXXX") && echo "TASK_FILE=$TASK_FILE"
```

Write that text, verbatim, into the printed path with the Write tool (never into
shell code) and set `TASK_FILE` to the path. Then create the batch. A
`TASK_FILE` that is already set wins; with the flag, leave it unset and the block
takes the path from the arguments:

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
case "${RESEARCH_MODE-}:${VALIDATE_MODE-}:${GSD_WS+set}" in
  true:true:set) QB_OPTIONS_JSON='{"modes":["research","validate"]}' ;;
  true:false:set) QB_OPTIONS_JSON='{"modes":["research"]}' ;;
  false:true:set) QB_OPTIONS_JSON='{"modes":["validate"]}' ;;
  false:false:set) QB_OPTIONS_JSON='{"modes":[]}' ;;
  *) echo "ERROR: RESEARCH_MODE and VALIDATE_MODE must be true or false, and GSD_WS must be set (empty for the root), as Step 1 printed them. No batch was created: assign all three and run this block again." >&2; exit 1 ;;
esac
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
FILE_ARG=$(printf '%s' "$GSD_ARGS" | tr '\n' ' ' | sed -nE 's/(^|.*[[:space:]])--file([[:space:]]+|=)("([^"]*)"|'\''([^'\'']*)'\''|([^[:space:]]+)).*/\4\5\6/p')
TMP_LIST=""
# Only the list file made by the mktemp above is removed afterwards, never a file of the user's.
if [ -z "${TASK_FILE:-}" ]; then TASK_FILE=$FILE_ARG
elif [ "${TASK_FILE%/*}" = "${quick_dir%/quick}" ]; then case "${TASK_FILE##*/}" in .quick-batch-task-list-??????) TMP_LIST=$TASK_FILE ;; esac; fi
case "$quick_dir" in */.planning/*) ROOT_DIR=${quick_dir%/.planning/*} ;; *) ROOT_DIR=$PWD ;; esac
case "$TASK_FILE" in /* | [A-Za-z]:*) ;; *) if [ ! -f "$ROOT_DIR/.planning/$TASK_FILE" ] && [ -f "$ROOT_DIR/$TASK_FILE" ]; then TASK_FILE="$ROOT_DIR/$TASK_FILE"; fi ;; esac
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
: "${GSD_WS?}"
QB_CREATE_JSON=$(gsd_run quick-batch create --file "$TASK_FILE" --base-revision "$(git rev-parse HEAD)" --options "$QB_OPTIONS_JSON" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) && QB_CREATE_RC=0 || QB_CREATE_RC=$?
if [ -n "$TMP_LIST" ]; then rm -f -- "$TMP_LIST"; fi
```

```bash
if [[ "$QB_CREATE_JSON" == @file:* ]]; then QB_CREATE_JSON=$(cat "${QB_CREATE_JSON#@file:}"); fi
```

**If `$QB_CREATE_RC` is non-zero:** the task list failed to parse (fewer than
2 items — row 2/12) or the dependency DAG was invalid. Print the CLI's error
message verbatim and STOP. Do not dispatch anything.

**Otherwise:** parse `$QB_CREATE_JSON` for `batchId` and `manifest` (every
item starts `pending`, wave `0` — no dependency/file-overlap signal exists
yet before planning; this is expected, not a bug, per the design's negative-
space note).

```bash
BATCH_ID=$(printf '%s' "$QB_CREATE_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).batchId??""))}catch{process.stdout.write("")}})')
BATCH_MANIFEST_JSON=$(printf '%s' "$QB_CREATE_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(JSON.stringify(j.manifest))}catch{process.stdout.write("")}})')
ITEM_COUNT=$(printf '%s' "$BATCH_MANIFEST_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.items.length))}catch{process.stdout.write("0")}})')
```

Report to user:
```
Creating quick batch ${BATCH_ID}: ${ITEM_COUNT} item(s).
Manifest: ${quick_batches_dir}/${BATCH_ID}/BATCH.json
```

Continue to Step 3 in `quick-batch.md`.
