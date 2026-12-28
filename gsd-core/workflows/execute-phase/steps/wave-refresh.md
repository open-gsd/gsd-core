# Wave-boundary refresh (#5966)

Read and follow this fragment from `execute-phase.md` step 9 of `execute_waves`, and from
`cross_ai_delegation` when delegation leaves `execute_waves` no plan to run or the user aborts it. It owns the rule for what a
plain run does after each wave, so the host stays inside its byte budget.

A plain run here is one without `--wave` or `--interactive`. `--wave N` keeps its meaning: one wave,
then `partial-wave.md` decides what follows. Such a run reads this fragment only when a failure in its wave
is unresolved (step 2 below says when), and only to stop: go straight to § When the run stops, with the
incomplete plans of wave {WAVE_FILTER} in step 1's read that the `--gaps-only` filter (when set) keeps as its
`RUN_SCOPE`. `--interactive`, and a Copilot run that takes
`check_interactive_mode`'s inline path (`COPILOT_SEQUENTIAL`), run plans inline instead of
`execute_waves` and never read this fragment, so they record no `RUN_SCOPE`.

## The run's original scope

`RUN_SCOPE` is fixed once, by step 1 of `discover_and_group_plans`: the ids of every incomplete plan in
that first read that the `--gaps-only` filter (when set) keeps, whatever its `ready` or `blocked_by`
value, one that `ready-wave-gate.md` skipped for its external job or for `mark-and-skip` included. A refresh never
widens it. A plan id that was not in that first read is never dispatched by this run, even when it is ready.

The run keeps four more sets beside it: the plans it has dispatched (one whose delegation failed is not among them until the normal
executor runs it), the plans it saw fail at step 6 or
7 that the user continued past, the plans the user chose to `mark-and-skip` at `safe_resume_gate`, and the plans
whose failed cross-AI delegation the user chose to `skip`. Retrying and continuing are separate
choices at step 6 or 7, and a refresh never re-dispatches a plan, so a plan a retry completed never enters the second set. All five live in this
run's context, not on disk. A resumed run (`/gsd:pause-work`, then `/gsd:execute-phase` in a fresh session) is a new run: its step 1 records a new
`RUN_SCOPE` from what is still incomplete, all four sets start empty, and a plan that failed with a SUMMARY
reads as complete to it, so its own `verify_phase_goal` judges that plan. Within one run, if `RUN_SCOPE`
or any of the sets can no longer be stated, stop as below rather than refresh from an empty one: an empty
scope would read as "nothing incomplete" and continue into verification.

## One wave per entry

`execute_waves` runs one wave each time it is entered: step 1's selection supplies the first, and this
fragment supplies every later one, so a plain run never goes back to a later wave of step 1's selection.
Its heartbeats (`wave {N}/{M}`) count across the run: `{N}` is the number of waves this run has
dispatched, the current one included, and `{M}` is `{N}` plus the waves after the current one in the
selection it came from (step 1's for the first wave, the latest refresh's after that), so `{M}` can
change at a refresh.

## After each wave

1. **Reconcile first.** After an `execute_waves` wave, every plan in it has reached a terminal state and
   steps 5 to 8 have run for it (step 8 is skipped when a failure is unresolved). When `cross_ai_delegation` sent you here instead, no
   executor ran. The **Cross-AI delegation** rule of `ready-wave-gate.md` must have been followed for each plan it
   handled, so that the plan's work is in `HEAD`, where the next wave's worktree executors start. If any of that
   is still open, do it first. Each plan wrote a validated SUMMARY and counts as dispatched, but a SUMMARY does not
   say the project still builds: every wave it handled whole must have been through the post-merge build and test
   gate, or a build broken in one wave goes unnoticed while later waves run on top of it. With the work
   committed, and before anything else here, run step 5.6 and then step 5.8 for each such wave that has not had them yet. `workflow.post_merge_gate` still
   decides whether the gate runs its commands, and a failure gets step 5.8's choices, as in any other wave. Steps 5,
   5.5, 5.7, 5.75 and 6 to 8 stay skipped for such a wave; delegation validated the SUMMARY and updated STATE and
   ROADMAP itself. A failed delegation never reaches this step (retry and skip
   resolve it first, and an abort goes straight to § When the run stops), so step 2 has no checkpoint or failed plan
   to read and the refresh goes on at step 3.
2. **Stop instead of refreshing** when any of these holds:
   - a checkpoint is still awaiting the user's response;
   - a failure is unresolved: a plan of the finished wave failed, and neither a retry completed it nor
     the user chose to continue at step 6 or 7;
   - every plan of the finished wave failed and no retry completed one: `failure_handling`'s systemic
     stop. Steps 6 and 7.3 offer no Continue for such a wave. Once a retry completes one of its plans, ask
     Continue/Stop for each plan still failed before applying the condition above.
3. **Re-read the index** from the orchestrator's worktree with the block below. Fenced blocks are separate
   shells, so it sets the phase number again, parses the run's `--ws` from its arguments as
   `initialize` and `steps/verify-phase-goal.md` do, and re-pins the root the way the `execute_waves`
   cwd-drift guard does (#48). `@file:<path>` is `output()`'s form for an index over 50,000 characters. The
   CLI prints that file's JSON in its place (#1891), and the block does the same if the pointer itself
   arrives, as `initialize` does. It fails closed: it stops on a failed read, on an `@file:` path it cannot
   read, on an answer that is not a JSON plan index, and on one that carries a top-level `error` or no
   plans, which is how `phase-plan-index` reports a phase it cannot find or that matches more than one
   directory, with exit 0.

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] && ORCHESTRATOR_WT=$(gsd_run query project-context --raw 2>/dev/null) && [ -n "$ORCHESTRATOR_WT" ] || { echo "FATAL: not inside a git worktree (#48)." >&2; exit 1; }
case "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" in agent-*|worktree-agent-*|worktree-wf_*) echo "FATAL: orchestrator cwd is inside an agent worktree; run the execute_waves cwd-drift guard (#48)." >&2; exit 1 ;; esac
PHASE_NUMBER="{phase_number}"
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
PLAN_INDEX=$(cd "$ORCHESTRATOR_WT" && gsd_run query phase-plan-index ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_NUMBER}") || { echo "FATAL: the phase-plan-index re-read failed; stop, never dispatch from an empty index." >&2; exit 1; }
# `@file:<path>` stands for the JSON in that file (an index over 50,000 characters).
if [[ "$PLAN_INDEX" == @file:* ]]; then
  INDEX_FILE="${PLAN_INDEX#@file:}"
  PLAN_INDEX=$(cat "$INDEX_FILE") || { echo "FATAL: the phase-plan-index re-read answered with $INDEX_FILE, which cannot be read; stop, never dispatch from it." >&2; exit 1; }
fi
# A bare PLAN.md is a plan whose id is empty.
INDEX_KIND=$(printf '%s' "$PLAN_INDEX" | node -e 'const i = JSON.parse(require("fs").readFileSync(0, "utf8")), p = i.plans; console.log(i.error !== undefined || (Array.isArray(p) && p.length === 0) ? "no-plans" : p.every((x) => typeof x.id === "string") ? "plans" : "other");' 2>/dev/null) || INDEX_KIND=other
case "$INDEX_KIND" in
  plans) ;;
  no-plans) printf '%s\n' "$PLAN_INDEX" >&2; echo "FATAL: the phase-plan-index re-read found no plans; stop, never dispatch from an empty index." >&2; exit 1 ;;
  *) echo "FATAL: the phase-plan-index re-read is not a plan index; stop, never dispatch from it." >&2; exit 1 ;;
esac
# The index can be long enough for the output to be cut before it is read, so a file holds it too. gsd-tools
# removes `gsd-` files over five minutes old from the `gsd` folder of its own temp directory, normally this
# one, but only when it writes an answer over 50,000 characters there, so the copies can stay. Under Git Bash,
# `cygpath -m` names it as Windows tools do: they cannot open a `/tmp/` path.
INDEX_COPY=$(mkdir -p "${TMPDIR:-/tmp}/gsd" && mktemp "${TMPDIR:-/tmp}/gsd/gsd-plan-index-XXXXXX") && printf '%s\n' "$PLAN_INDEX" > "$INDEX_COPY" && echo "The whole plan index is also in $(cygpath -m "$INDEX_COPY" 2>/dev/null || printf '%s' "$INDEX_COPY"): read it there if this output is cut." >&2
printf '%s\n' "$PLAN_INDEX"
```

The block prints the index, and on stderr the path of a file that holds it too. If any of the output was
cut or shortened, read that file to its end before filtering (with no path printed, or that file gone, run the
block again with its output sent to a file): a plan the cut hides would read as one that does not exist, and the run
could go on to verification without it. Apply § Filtering from step 1 again, the #4628
readiness skip and the `blocked_by` skip included, then:

- keep only plans in `RUN_SCOPE`;
- drop every plan this run already dispatched (a retry belongs to step 6 or 7, never to a refresh);
- drop every plan the user chose to `mark-and-skip` at `safe_resume_gate`, by the rule in `ready-wave-gate.md`: it
  has no SUMMARY, so the index still lists it as ready;
- drop every plan that depends, directly or through another dropped plan, on a plan this run saw fail
  at step 6 or 7 and the user continued past. The index counts a written SUMMARY as complete even when
  its spot-check failed, so such a dependent reads `ready: true` with nothing unresolved: find it by its
  `depends_on`. An entry there can be a short form instead of an `id`. Ignoring case, it names the plan
  with that `id`; else the one whose phase and plan number it is (`24-01` names `24-01-auth-hardening`,
  and `PROJ-24-01-auth` under a project code); else the one with that bare plan number (`01`). An entry
  that fits more than one plan names each of them here. Continuing lets the run go on, never the failed
  plan's dependents;
- last, drop every plan that has an external job, by the **External job** rule of `ready-wave-gate.md`. Where that
  rule dispatches nothing because of a plan's manifests, stop as below and report the manifests.

This re-read is the only thing that widens the selection: a plan that became ready because its
predecessor finished is dispatched here, never earlier. From here on, a plan's JSON (`id`,
`files_modified` and the rest) comes from this read, not step 1's.

4. **Stop on no progress:** the refreshed selection is empty while an incomplete plan in `RUN_SCOPE`
   remains. Because a refresh never selects a plan this run already dispatched, it can never select the
   same plans again: each refresh either dispatches plans no earlier wave ran or stops here.
5. **Dispatch** the earliest wave of the refreshed selection along the path step 1's selection took.
   First run the pre-wave dependency check (step 7b,
   `gsd-core/references/execute-phase-between-wave-reset.md`) on that wave's plans: in a plain run this is
   the only place it runs, because step 7b comes before the refresh has chosen them. Then
   `cross_ai_delegation` over that wave's plans only, leaving out each plan the user already chose to `skip`
   there (it goes to the normal executor), then `execute_waves` from its entry, the cwd-drift
   guard first, for the plans delegation did not handle. When delegation handles all of them, run this
   fragment again from step 1, which puts that wave through the build and test gate before the next re-read. If the user aborts a delegation, in this wave or the first, the run ends:
   go straight to § When the run stops, and report the aborted plan as failed.

**When the refreshed selection is empty and no incomplete plan in `RUN_SCOPE` remains**, the wave loop is
done. Stop as below, naming the plan, when either holds:

- the index lists an incomplete plan whose id was not in step 1's read;
- this run continued past a failed plan at step 6 or 7: its SUMMARY makes it complete to the index, and
  this run counts it failed.

Otherwise continue to `aggregate_results` as before.

## When the run stops

Every stop above ends here, the one for a failed plan the user continued past included, and so does a
`--wave` run with a failure unresolved. This is the partial-wave rule
(`partial-wave.md`) applied to a plain run, and it replaces
`aggregate_results` for this run. Print the `aggregate_results` table for what did run, headed
`## Phase {X}: {Name} Execution Stopped` instead of `Execution Complete`. Keep the words
`Execution Stopped` in English whatever `response_language` is: the workflows that launch this one look
for them. Then:

- Report every failed or incomplete plan in `RUN_SCOPE` by name with its reason: blocked by halted
  `{blocked_by}`; waiting on incomplete predecessors `{unresolved_dependencies}` (2b's form, from
  `ready-wave-gate.md`), leaving out those this run has completed since that read; waiting on failed
  `{plan ids}`; its SUMMARY says `status: blocked`; failed; awaiting a checkpoint; waiting on its
  external job (`external_job_waiting`), or, once that job has ended, its manifest's `status`; skipped by the user at `safe_resume_gate`; not started because the run stopped first; or, when none of these
  holds, what kept it from finishing. Name every incomplete plan whose id was not in step 1's read as added
  after this run started.
- For each failed plan that wrote a `SUMMARY.md` (look for the file: a stop at step 2 comes before the re-read,
  so the index in hand can be older), say in the report that the next run skips it and, unless its SUMMARY
  says `status: halted`, dispatches the dependents this stop held back that nothing else blocks, or with `--wave` only those in the
  wave it names (a `status: blocked` SUMMARY reads as none, so that plan runs again). To execute the plan again first, the
  user deletes its `SUMMARY.md` (and commits the deletion when `.planning/` is tracked) before re-running.
  If the plan has commits, they are still there: `safe_resume_gate` checks only the active incomplete plan, once, before
  step 1, and offers `re-execute from scratch` for that one when it finds production commits of the plan
  and no external job for it. For any other plan without an external job, the user reverts its commits first, or it runs
  on top of them without a prompt.
- Do NOT run `verify_phase_goal`, and do NOT mark the phase complete in ROADMAP or STATE.
- Leave `REQUIREMENTS.md` as the waves left it, and say so in the report when this run counts a plan
  failed: a requirement that plan's SUMMARY let its executor or step 5.7 (`post-wave-requirements.md`)
  mark `Complete` stays marked until a later run reaches `verify_phase_goal`, whose `gaps_found` verdict
  reverts it (`execute-phase-requirement-revert.md`).
- Present the footer below, then exit: skip the rest of `execute-phase.md`. Write `--gaps-only` in place of
  `{gaps_flag}` when this run had it, and nothing otherwise: without the flag, the next run would take in
  plans this one left out. Add `--cross-ai` or `--no-cross-ai` after it when this run had one: without it, the config
  decides again which plans go to the external command. When this run had `--wave N`, add its command to the footer too:
  `/gsd:execute-phase {phase} --wave {WAVE_FILTER} {gaps_flag} ${GSD_WS}  # Run only this wave's incomplete plans`.

```markdown
## Phase {X}: stopped with failed or incomplete plans

{failed or incomplete plan ids, each with its reason}

/gsd:execute-phase {phase} {gaps_flag} ${GSD_WS}    # Continue remaining waves once the reasons above are cleared
```
