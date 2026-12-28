# End of an inline run (#7387)

Read and follow this fragment from `execute-phase.md` (`check_interactive_mode`, `initialize` or
`cross_ai_delegation`), in a run with `--interactive` or with `COPILOT_SEQUENTIAL`: after the last plan, and at
once when the user picks Stop, stops in the middle of a plan or aborts a cross-AI delegation. Start no further
plan here and ask the user nothing new.

## Read the index again

The read of `discover_and_group_plans` is old: it predates each SUMMARY this run wrote. Run this block.

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
PHASE_NUMBER="{phase_number}"
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
PLAN_INDEX=$(gsd_run query phase-plan-index ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_NUMBER}") || { echo "FATAL: the phase-plan-index read failed; stop." >&2; exit 1; }
# `@file:<path>` stands for the JSON in that file (an index over 50,000 characters).
if [[ "$PLAN_INDEX" == @file:* ]]; then
  PLAN_INDEX=$(cat "${PLAN_INDEX#@file:}") || { echo "FATAL: the phase-plan-index answer file cannot be read; stop." >&2; exit 1; }
fi
printf '%s' "$PLAN_INDEX" | node -e '
const index = JSON.parse(require("fs").readFileSync(0, "utf8"));
if (index.error !== undefined || !Array.isArray(index.plans) || index.plans.length === 0) process.exit(1);
for (const p of index.plans) {
  if (p.has_summary === true) continue;
  console.log(JSON.stringify({ id: p.id, wave: p.wave, ready: p.ready, blocked_by: p.blocked_by, unresolved_dependencies: p.unresolved_dependencies, gap_closure: p.gap_closure }));
}
console.log("END OF INCOMPLETE PLANS");
' || { printf '%s\n' "$PLAN_INDEX" >&2; echo "FATAL: the phase-plan-index answer is not a plan index; stop." >&2; exit 1; }
```

Output without its last line, `END OF INCOMPLETE PLANS`, is cut: run the block again with its output sent to
a file named by `mktemp`, read that file to its end and remove it.

A block that fails ends the run: a failed read never counts as nothing left, so never verify. Print the report
under `## Decide`, heading unchanged, with the error as the reason in place of the plans, and do what its list
says. The `--gaps-only` stop below ends the same way.

## Decide

The lines above that line are the plans without a completion record (no SUMMARY.md, or `status: blocked`). A
plan this run counts as failed (`## Self-Check: FAILED`, or a failure the user continued past) is left too, though it has a SUMMARY: add it.

Which of them count for this run:

- with `--gaps-only`, only one with `gap_closure: true` (a line with no `gap_closure` key is the same STOP as
  in `discover_and_group_plans`, never an empty selection);
- with `--wave N`, only one whose `wave` is N;
- with both flags, only one that meets both; with neither, every one.

**No plan that counts is left:** if other plans are incomplete, first name their ids in one line. Then:

- with `--wave N`, when an incomplete plan is left (with `--gaps-only`, a gap plan), this file ends the run:
  Set `PHASE_NUMBER` to this phase's number,
  read `execute-phase/steps/partial-wave.md` for its wording only and print
  the `## Wave {WAVE_FILTER} Complete` report of `handle_partial_wave_execution`, next commands included, but
  do not run that file's index read (it has no `--ws`). Do not verify, leave the phase open, and exit.
  Both commands of that report get the flags this run had (`--interactive`, `--gaps-only`, `--cross-ai`/`--no-cross-ai`);
  this run's `--wave` goes on neither, and the command with a `--wave` of its own keeps it.
- otherwise, go on to `aggregate_results` and verification as usual. Do not read `partial-wave.md` then,
  also when `execute-phase.md` says to read it after `aggregate_results`: the list above already answers it.

**Plans that count are left:** this file ends the run, with `--wave` too, and `partial-wave.md` is not read for
it. Print the report below instead of the `aggregate_results` one. Keep the words `Execution Stopped` in
English whatever `response_language` is. Name each of these plans with the first reason that fits:

- failed (if it has a SUMMARY that is not `status: blocked`, say that a later run skips it while that file
  exists);
- blocked by halted `{blocked_by}`;
- skipped by the user;
- stopped by the user before or during it (an aborted cross-AI delegation included);
- waiting on incomplete predecessors `{unresolved_dependencies}`;
- ready now because its predecessor finished in this run;
- otherwise, what kept it from finishing.

Then:

- Do NOT run `verify_phase_goal`, and do NOT mark the phase complete in ROADMAP or STATE.
- Then exit: skip the rest of `execute-phase.md`.
- In the command, each `{..._flag}` is the flag as this run had it (`--interactive`, `--gaps-only`, `--wave N`,
  `--cross-ai` or `--no-cross-ai`), and nothing otherwise.

```markdown
## Phase {X}: {Name} Execution Stopped

{each plan id that counts with its reason, or the error}

/gsd:execute-phase {phase} {interactive_flag} {gaps_flag} {wave_flag} {cross_ai_flag} ${GSD_WS}    # Continue
```
