# Sequential root pin (#4254)

Apply response_language to all user-facing prose — narration between tool calls, status
updates, progress notes, and findings included; preserve code, paths, and identifiers.

Read and execute this fragment from `execute-phase.md`'s **Sequential mode** branch before
composing any sequential dispatch prompt. It owns the sequential root-pin build-time embed,
the `<required_reading>` root substitution, and the wave serialization rules.

## Sequential-dispatch check (#6594)

Run this section immediately before every **sequential** executor dispatch: the `Agent()` call, or
inline executor, that omits `isolation="worktree"` (execute-phase "Sequential mode"; quick Step 6
when `ISOLATION=none`; quick-batch `isolation == "none"`; execute-plan Pattern A when isolation is
none or degraded). The sequential executor's step 0 (`agents/gsd-executor.md`) refuses every commit
when `git.base-branch --is-protected` is not `false`, so dispatching onto a protected branch without
`git.allow_default_branch_commits: true` burns an executor run on a guaranteed refusal. This check
asks the executor's own query first. Shell variables do not survive across Bash calls (#4915), so
run it as its own Bash call, right before composing the dispatch. Worktree-isolated dispatch does
not run it, and `handle_branching` does not read this file.

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
CURRENT_BRANCH=$(git branch --show-current 2>/dev/null || true)
IS_PROTECTED=$(gsd_run query git.base-branch --is-protected "$CURRENT_BRANCH") || IS_PROTECTED=""
if [ -z "$IS_PROTECTED" ]; then
  echo "⚠ Could not determine whether '$CURRENT_BRANCH' is protected — the query failed. Continuing." >&2
elif [ "$IS_PROTECTED" != false ]; then
  echo "PROTECTED_SEQUENTIAL_DISPATCH: '$CURRENT_BRANCH' is a protected branch and git.allow_default_branch_commits is not true; the sequential executor would refuse every commit." >&2
  exit 3
fi
```

**If the output contains `PROTECTED_SEQUENTIAL_DISPATCH`:** do not dispatch the executor. Ask the user
once with `AskUserQuestion` (when `TEXT_MODE` is active, a plain-text numbered list and the user types
the number), naming the branch and `git.allow_default_branch_commits`:

1. **Allow commits on this branch for this project** — run
   `gsd_run query config-set git.allow_default_branch_commits true`, then re-run this check; it now passes.
2. **Create a branch** — the user creates or switches to a branch, then this check is re-run on it.
3. **Stop** — end the run without dispatching.

The check halts on any value other than `false`, matching the executor's `!= "false"` predicate.
A non-zero exit WITHOUT the marker (for example the launcher's `exit 1` "gsd-tools.cjs not found")
also means stop: do not dispatch.

Never dispatch the sequential executor while this check halts. Only the empty-result "could not
determine" warning continues: the executor's own fail-closed refusal still applies.

## Root pin — ORCHESTRATOR build-time embed (#4254; NOT a sub-agent runtime step)

Before this dispatch, read `gsd-core/references/worktree-path-safety.md` step 0p
("Supplied-root pin") and copy its guard template into this prompt inside a
`<project_root_pin>` block, substituting `{PINNED_ROOT}` with the literal value of
`$ORCHESTRATOR_WT` resolved at execute_waves entry, shell-single-quoted per that section's
composition contract — the dispatched prompt must carry the bound, runnable guard verbatim
(or, under `workflow.dispatch_embed: path`, the one line below that runs it from a file);
do not pass this instruction through in its place.

**By path (#5080):** when `gsd_run query config-get workflow.dispatch_embed --raw` prints
`path`, deliver the same bound guard by file instead of copying it into every prompt. Once per
run, before the first sequential dispatch, write the guard (identical `{PINNED_ROOT}`
substitution and quoting contract) to a file in the checkout's git dir, followed by a line
that prints this run's ok line (`gsd-root-pin-ok-` and the `cksum` of the guard text above it),
then prove it bound before any dispatch uses it:

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
[ -n "$ORCHESTRATOR_WT" ] || ORCHESTRATOR_WT=$(gsd_run query project-context --raw 2>/dev/null)
GSD_PIN_GIT_DIR=""
if [ -n "$ORCHESTRATOR_WT" ]; then GSD_PIN_GIT_DIR=$(git -C "$ORCHESTRATOR_WT" rev-parse --absolute-git-dir) || GSD_PIN_GIT_DIR=""; fi
case "$GSD_PIN_GIT_DIR" in *'
'*) GSD_PIN_GIT_DIR="" ;; esac
if [ -z "$GSD_PIN_GIT_DIR" ]; then echo "ROOT_PIN_HALT=git-dir"; echo "FATAL: no usable git dir for ORCHESTRATOR_WT, root-pin guard file not written (#5080)" >&2; exit 1; fi
ROOT_PIN_FILE="$GSD_PIN_GIT_DIR/gsd-root-pin.sh"
if [ -e "$ROOT_PIN_FILE" ] && [ ! -f "$ROOT_PIN_FILE" ]; then echo "ROOT_PIN_HALT=path"; echo "FATAL: root-pin guard file could not be written (#5080)" >&2; exit 1; fi
GSD_PIN_TMP=$(mktemp "$GSD_PIN_GIT_DIR/gsd-root-pin.XXXXXX") || { echo "ROOT_PIN_HALT=write"; echo "FATAL: root-pin guard file could not be written (#5080)" >&2; exit 1; }
if ! cat >| "$GSD_PIN_TMP" <<'GSD_ROOT_PIN'
{the bound step-0p guard}
GSD_ROOT_PIN
then rm -f "$GSD_PIN_TMP"; echo "ROOT_PIN_HALT=write"; echo "FATAL: root-pin guard file could not be written (#5080)" >&2; exit 1; fi
GSD_PIN_SUM=$(cksum < "$GSD_PIN_TMP") || GSD_PIN_SUM=""
ROOT_PIN_OK=$(printf '%s\n' "$GSD_PIN_SUM" | awk 'NR == 1 && NF == 2 && $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ { ok = "gsd-root-pin-ok-" $1 "-" $2 } END { if (NR == 1 && ok != "") print ok }') || ROOT_PIN_OK=""
if [ -z "$ROOT_PIN_OK" ]; then rm -f "$GSD_PIN_TMP"; echo "ROOT_PIN_HALT=checksum"; echo "FATAL: root-pin guard file could not be written (#5080)" >&2; exit 1; fi
if ! printf 'echo %s\n' "$ROOT_PIN_OK" | cat >> "$GSD_PIN_TMP"; then rm -f "$GSD_PIN_TMP"; echo "ROOT_PIN_HALT=append"; echo "FATAL: root-pin guard file could not be written (#5080)" >&2; exit 1; fi
GSD_PIN_OTHER=$(mktemp -d) || { rm -f "$GSD_PIN_TMP"; echo "ROOT_PIN_HALT=self-check"; echo "FATAL: root-pin self-check could not run (#5080)" >&2; exit 1; }
if ! git init -q "$GSD_PIN_OTHER" || ! git -C "$GSD_PIN_OTHER" -c core.hooksPath=/dev/null -c user.name=gsd -c user.email=gsd@localhost -c commit.gpgsign=false commit -q --no-verify --allow-empty -m pin || ! GSD_PIN_OUT=$(cd "$ORCHESTRATOR_WT" && BASH_ENV='' bash "$GSD_PIN_TMP") || [ "$GSD_PIN_OUT" != "$ROOT_PIN_OK" ] || [ "$(cd "$GSD_PIN_OTHER" && BASH_ENV='' bash "$GSD_PIN_TMP" 2>/dev/null)" = "$ROOT_PIN_OK" ]; then
  rm -rf "$GSD_PIN_OTHER" "$GSD_PIN_TMP"; echo "ROOT_PIN_HALT=self-check"; echo "FATAL: root-pin guard file failed its bound self-check (#5080)" >&2; exit 1
fi
rm -rf "$GSD_PIN_OTHER"
if ! mv -f "$GSD_PIN_TMP" "$ROOT_PIN_FILE" || [ ! -f "$ROOT_PIN_FILE" ] || [ -e "$GSD_PIN_TMP" ]; then
  rm -f "$GSD_PIN_TMP"; echo "ROOT_PIN_HALT=install"; echo "FATAL: root-pin guard file could not be written (#5080)" >&2; exit 1
fi
echo "ROOT_PIN_FILE=$ROOT_PIN_FILE"
echo "ROOT_PIN_OK=$ROOT_PIN_OK"
```

A shell that did not inherit `ORCHESTRATOR_WT` re-pins it with `gsd_run query project-context --raw`. The
self-check runs the temp file from the pinned checkout, where it must exit 0 with
`ROOT_PIN_OK` as its output, and from a new checkout with one empty commit, where its output must differ; only a
file that passes both is renamed into place. When the write step halts, it prints `ROOT_PIN_HALT=` and the stage
that stopped it (`git-dir`, `path`, `write`, `checksum`, `append`, `self-check` or `install`) before its FATAL line;
when the git dir path it reads holds a newline (a checkout's own `.git` under a path that holds one, say), it halts at
`git-dir`, since the printed path could not be read back. A failed
self-check halts the phase (surface a blocker); never dispatch against that file. The quoted heredoc stops anything
expanding at write time. Rewrite the file on every run and reuse it for each later dispatch this step composes in the
run. Each dispatch's `<project_root_pin>` block then holds this one line, with the printed
`ROOT_PIN_FILE` path and `ROOT_PIN_OK` value single-quoted per the same contract:

```bash
if ! GSD_PIN_OUT=$(BASH_ENV='' bash '<absolute value of $ROOT_PIN_FILE>') || [ "$GSD_PIN_OUT" != '<value of ROOT_PIN_OK>' ]; then echo 'FATAL: root-pin guard missing or failed (#5080)' >&2; exit 1; fi
```

The line passes only when the file exits 0 and prints the `ROOT_PIN_OK` this run's write step printed, which the bound
guard does only from the pinned checkout or an immediate submodule of it, as the inline guard allows. A missing or empty
file, one cut off before its last line, a file whose ok line differs from this run's (one written for an older
gsd-core's guard text, say), an unbound pin and a foreign checkout all print FATAL and exit 1, which also stops any command after it in the same shell. The empty
`BASH_ENV=''` keeps the child `bash` from sourcing a startup file first. Two runs that write the same guard text
write the same file, so a rewrite leaves the lines composed before it passing.

In this dispatch's `<required_reading>`, also replace the self-derivation line
`PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)` with
`PROJECT_ROOT='<the same literal $ORCHESTRATOR_WT>'` — a sequential executor must never
re-derive its root from its own (possibly drifted) cwd. This substitution is sequential-mode
ONLY: worktree-mode dispatches keep the self-derived line — an isolated executor's own
toplevel IS its correct (and intentionally different) worktree, and substituting the
orchestrator's root there would break every worktree-mode dispatch.

## Wave serialization (moved verbatim from the host step — ADR-857 Phase 6 ceiling, #1168)

When worktrees are disabled for a plan (per-plan or project-level), that plan's executor runs
on the main working tree. If **any** plan in the current wave dropped to sequential mode,
execute the affected plan(s) **one at a time** to avoid concurrent writes to the main working
tree — plans in the same wave that retained worktree isolation can still run in parallel
alongside the sequential ones, but two non-worktree plans in the same wave must serialize.
When the project-level `USE_WORKTREES=false`, all plans in the wave serialize regardless of
the `PARALLELIZATION` setting.

## TDD gate split (#4696)

A plan stored in step 2.5 as `TDD_GATE_SPLIT=true` is in Sequential mode on purpose. Its single
`Agent()` call is replaced by the two foreground dispatches of Part 2 of
`gsd-core/workflows/execute-phase/steps/tdd-gate-split-dispatch.md`; follow that part now.
