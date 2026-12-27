Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

<step name="verify_phase_goal_regeneration">
**The one verification action for a phase (#5118, ADR-5057 Phase 4).** The verification owner
routes `stale` (and `missing`) to `execute-phase`; this file is what that route runs, and it is the
ONLY place the verification sequence is written, whole and in this order: the `verify:post` hook
dispatch with the SECURITY threats-open gate (`verify_post_security_gate`), the code-review gate,
the gap-closure parent-artifact close, the manifest-gated regression gate, the verifier dispatch,
the covered-input fingerprint, and the owner's status read. Two workflows include it —
`execute-phase.md` step `verify_phase_goal` and `verify-work.md` step `complete_session` (a report
routed to `execute-phase`) — and both run every step below, in order, identically. There is no
per-caller branch; what stays in `execute-phase.md` is only its own bookkeeping (the wave summary
table in `aggregate_results`, the roadmap/state writes after a `passed` verdict).

**Inputs — one bundle for both callers.** The `: "${GSD_WS?}"; gsd_run query init.execute-phase '{phase_number}' ${GSD_WS:+--ws=${GSD_WS##* }}`
(the number single-quoted, `'` as `'\''`) bundle (execute-phase loaded it in `initialize`; verify-work loads the same query before including
this file). From it: `phase_dir` (`PHASE_DIR`), `phase_number` (`PHASE_NUMBER`),
`verifier_model`, `verifier_enabled`, `phase_req_ids`, `requirements_path`, `section_manifest`,
`response_language`. The phase goal is the `**Goal**` of this phase in ROADMAP.md, loaded explicitly below as `PHASE_GOAL`
(`roadmap.get-phase --pick goal`, the query `verify-work/steps/mvp-uat-framing.md` uses) — the same
value for both callers, never left for the model to resolve. Resolve the rest the same way:

From the caller: `PHASE_NUMBER`, `PHASE_DIR`, `PHASE_REQ_IDS`. Write their values into each block that reads them, each single-quoted (`'` as `'\''`); when the IDs are null, set `PHASE_REQ_IDS=''`.

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
TDD_MODE=${TDD_MODE:-$(gsd_run loop render-hooks execute:post ${GSD_WS:+--ws=${GSD_WS##* }} --active-cap tdd)}
VERIFIER_SKILLS=$(gsd_run query agent-skills gsd-verifier ${GSD_WS:+--ws=${GSD_WS##* }})
# #5984: capability rules addressed to this verifier (active `contribution` hooks, `into: verifier`, at execute:post). Advisory: any failure leaves the prompt without them and never blocks verification.
# Hooks with kind == "contribution" reach an agent through that role's landing site: into: verifier here (#5984), into: code-reviewer in the review workflows (#4790).
VERIFIER_HOOKS_JSON=$(gsd_run loop render-hooks execute:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw 2>/dev/null) || VERIFIER_HOOKS_JSON=""
if [[ "$VERIFIER_HOOKS_JSON" == @file:* ]]; then VERIFIER_HOOKS_JSON=$(cat "${VERIFIER_HOOKS_JSON#@file:}" 2>/dev/null || true); fi
# A literal closing tag inside a fragment is escaped so third-party text cannot end the block early.
VERIFIER_CONTRIBUTIONS=$(printf '%s' "$VERIFIER_HOOKS_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const h=(JSON.parse(s).activeHooks||[]).filter(x=>x&&x.kind==="contribution"&&x.into==="verifier"&&x.fragment&&typeof x.fragment.inline==="string"&&x.fragment.inline!=="").map(x=>x.fragment.inline.split("</capability_verifier_rules>").join("<"+String.fromCharCode(92)+"/capability_verifier_rules>"));if(h.length)process.stdout.write("<capability_verifier_rules>\n"+h.join("\n\n")+"\n</capability_verifier_rules>")}catch(e){}})' 2>/dev/null || true)
CONTEXT_WINDOW=$(gsd_run query config-get context_window --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "200000")
PHASE_GOAL=$(gsd_run query roadmap.get-phase "${PHASE_NUMBER}" ${GSD_WS:+--ws} ${GSD_WS:+"${GSD_WS##*[[:space:]]}"} --pick goal)
```
</step>

<step name="verify_post_security_gate">
**`verify:post` hook dispatch and the SECURITY threats-open gate.** This runs BEFORE the verifier
writes (and fingerprints) the report, so the dispatch takes no `--after-fingerprint` — nothing is
fingerprinted yet, and gating on it here would be a no-op by construction (the allowlisted exception
in `scripts/lint-verify-lifecycle-writes.allowlist.json`).

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
VERIFY_POST_HOOKS_JSON=$(gsd_run loop render-hooks verify:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw)
SECURITY_FILE=$(ls "${PHASE_DIR}"/*-SECURITY.md 2>/dev/null | head -1)
```

Dispatch every `kind == "step"` hook per @~/.claude/gsd-core/references/loop-hook-dispatch.md (skip when none). The secure-phase routing below applies when that specific hook is active.

If no active secure-phase step hook exists: skip.

If an active secure-phase step hook exists AND `SECURITY_FILE` is empty (no SECURITY.md yet):
Include in the next-steps routing output:
```
⚠ Security enforcement enabled — run before advancing:
  /gsd:secure-phase {PHASE} ${GSD_WS}
```

If an active secure-phase step hook exists AND SECURITY.md exists: check frontmatter `threats_open`. If > 0:
```
⚠ Security gate: {threats_open} threats open
  /gsd:secure-phase {PHASE} — resolve before advancing
```
</step>

<step name="code_review_gate" required="true">
**This step is REQUIRED to evaluate the capability hook.** When the code-review capability is active, auto-invoke code review on the phase's source changes. Advisory only — never blocks execution flow. Also dispatches advisory execute:post gate hooks (e.g. tdd.review-checkpoint).

**Capability gate:**
```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
EXECUTE_POST_HOOKS_JSON=${EXECUTE_POST_HOOKS_JSON:-$(gsd_run loop render-hooks execute:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw)}
```

Dispatch `kind == "step"` hooks per @~/.claude/gsd-core/references/loop-hook-dispatch.md. `ref.skill == "code-review"`:

If no active code-review step hook exists: display "Code review skipped (code-review capability inactive)" and proceed to gate dispatch.

**Invoke review:**
```
Skill(skill="gsd-${ref.skill}", args="${PHASE_NUMBER}${GSD_WS:+ ${GSD_WS}}")
```

**Report the review, and record what happened to each finding.** Read and execute `gsd-core/workflows/execute-phase/steps/code-review-disposition.md`.
It parses REVIEW.md's frontmatter, states the per-severity counts, and writes
`<NN>-REVIEW-DISPOSITION.md` — one row per finding, defaulting to `open` — so a triaged finding is
distinguishable downstream from a forgotten one. It consumes `PHASE_DIR` and `PHASE_NUMBER`, and is
advisory throughout: it never blocks.

**Error handling:** If the Skill invocation fails or throws, catch the error, display "Code review encountered an error (non-blocking): {error}" and proceed to gate dispatch. Review failures must never block execution.

**Execute:post gate hook dispatch.** After code review, dispatch all active gate hooks from `EXECUTE_POST_HOOKS_JSON` where `kind == "gate"`. ⚠ **Validate `check` before shell use** (third-party manifest input; wherever `${hook.check.query}` appears, write the dot-normalized query, each `.` as `-`, and validate and pass that same value) — `loop-hook-dispatch.md` § `gate`. For a `check.query` gate run:

```bash
GATE_RESULT=$(gsd_run check ${hook.check.query} "${PHASE_NUMBER}" --raw) && CHECK_EXIT=0 || CHECK_EXIT=$?
```

For a `predicate` gate (ADR-2008 / #2008) run the block below. `PHASE_REQ_IDS` is the init bundle's `phase_req_ids`.

```bash
# same shell as the block above: gsd_run is already defined by its preamble
: "${GSD_WS?}"
PHASE_NUMBER='{phase_number}'
PHASE_DIR='{phase_dir}'
PHASE_REQ_IDS='{phase_req_ids}'
IFS= read -rd '' PREDICATE_JSON <<'GSD_PREDICATE_END' || true
<hook.check.predicate as compact one-line JSON>
GSD_PREDICATE_END
PREDICATE_JSON=${PREDICATE_JSON%$'\n'}
GATE_RESULT=$(gsd_run check predicate --predicate "$PREDICATE_JSON" --phase-dir "${PHASE_DIR}" --phase-number "${PHASE_NUMBER}" --phase-req-ids "${PHASE_REQ_IDS}" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) && CHECK_EXIT=0 || CHECK_EXIT=$?
```

`${hook.check.query}` is deliberately left unquoted: it is a multi-word query (verb plus flags) that must word-split, and it is safe only because it is charset-validated first per `loop-hook-dispatch.md` § `gate`.

**Gate evaluation** uses the same two-step contract as the `execute:wave:post` gates (`execute-phase/steps/wave-post-gate-hooks.md`) — EXCEPT for `tdd.review-checkpoint` under `TDD_MODE`, where the Proceed rule below overrides it: a non-zero `CHECK_EXIT` is a STOP for that gate, and the generic `onError: "skip"` continue-without-reading-`GATE_RESULT.block` arm never applies to it.

**TDD review escalation (overrides the advisory default for the `tdd.review-checkpoint` gate only).** The tdd `execute:post` gate is declared `blocking: false`, so by the generic contract above it displays its `message`/table and continues. There is ONE documented exception (see `~/.claude/gsd-core/references/execute-mvp-tdd.md`): under `TDD_MODE=true` a check that exits non-zero or is unreadable (a failed commit lookup included) stops the phase, per the Proceed rule; and when `TDD_MODE=true` AND `GATE_RESULT.block == true` (one or more TDD plans miss a RED or GREEN gate commit, or have no GREEN commit that follows a RED commit — `reason: green_before_red`, #5275; #4011 — no MVP condition), the end-of-phase TDD review escalates from advisory to **blocking under TDD** — refuse to mark the phase complete and present:

```
Phase blocked: {N} TDD plan(s) violate the RED→GREEN gate sequence under TDD.
Resolve and re-run /gsd:execute-phase, or record an acceptance with /gsd:execute-phase {phase} --force-mvp-gate "<reason>" to proceed anyway.
```

`--force-mvp-gate "<reason>"` (value required) writes one entry per violating FAIL row into `<phase-dir>/TDD-DEVIATIONS.md` frontmatter `deviations:` — fields `plan`, `violation`, `reason` (the flag value), `accepted_by` (`git config user.name`; when unset, the literal `unknown` — never an invented name), `accepted_at` (UTC ISO-8601) — matching the `overrides:` shape of `~/.claude/gsd-core/references/verification-overrides.md`; then re-runs `check tdd.review-checkpoint` and applies the Proceed rule to the new verdict. Accepted plans keep their FAIL row annotated `deviationAccepted` and no longer count as violations. The record persists, so a later re-run WITHOUT the flag proceeds (block=false) straight to the verifier. The gate reports an unreadable record or a failed commit lookup as the `unreadable` verdict (`passed: false`, exit UNAVAILABLE) — never a pass — and the Proceed rule below STOPS on that verdict under TDD. Quote every `reason`/`accepted_by` as a YAML double-quoted scalar so an embedded `"` or `: ` can never corrupt the record. Outside TDD mode, TDD-review violations remain advisory (table shown, execution continues).

**Proceed rule:** For `tdd.review-checkpoint` under `TDD_MODE`, evaluate in order. **(1) No usable verdict** — `CHECK_EXIT` non-zero, or `GATE_RESULT.passed == false` with a non-empty `GATE_RESULT.unreadable` array (the emitted unreadable payload's shape — the CLI serializes the payload only, which carries no `outcome` field): STOP — an unreadable plan, deviation record or commit lookup never passes; do NOT write entries, and do NOT proceed to `close_parent_artifacts`, `regression_gate`, the verifier, or `phase.complete`; surface the unreadable sources so `<phase-dir>/TDD-DEVIATIONS.md` (or the unreadable plan) can be repaired or deleted. For a source `commits of plan <id>`, the user must make git answer: show the reason and STOP; run no repository maintenance and remove no git lock file yourself. For a reason ending `git-timeout`, suggest that they run `git repack -d` (it deletes no unreachable object) in the repository it names, else in each repository of the workspace, then re-run. For `…:did-not-finish`, re-run first. For `git-unavailable`, they install git or fix PATH. For a plain `git-failed:rev-parse`, they create the repository or its first commit, or repair it. For `not-a-directory`, they clone the missing repository or correct `planning.sub_repos`; for `not-a-repo-root`, `escapes-root`, `invalid…` or `too-many…`, they correct `planning.sub_repos`. For anything else (`workspace-root-unreadable:…` included), they repair that repository and do not remove it from the config for that. Write or delete no deviation entry for it. **(2) `GATE_RESULT.block == true`:** when `FORCE_MVP_GATE_REASON` is set — and this write-and-rerun pass runs AT MOST ONCE per invocation — write deviation entries for the FAIL rows of `GATE_RESULT.rows` that are not already `deviationAccepted` (`violation` = `missing:<r.missing joined>`, or `green_before_red` when the row carries that reason; `reason` = `FORCE_MVP_GATE_REASON`; `accepted_by`/`accepted_at` as above), then re-run the `tdd.review-checkpoint` check exactly once and evaluate this Proceed rule on the fresh `GATE_RESULT`: an unreadable fresh verdict STOPs by (1), a still-blocked fresh verdict STOPs with the Phase blocked message (do not rewrite entries again this invocation), a clean one proceeds. When the flag is absent, STOP — do NOT proceed to `close_parent_artifacts`, `regression_gate`, the verifier, or `phase.complete`. **(3) Otherwise** proceed normally.
</step>

<step name="close_parent_artifacts_dispatch">
**Gap-closure parent artifacts (its original place: after the code-review gate, before the regression
gate).** If `section_manifest` is `null` or `"gap-closure-artifacts"` is in its `included` list: read
and execute `gsd-core/workflows/execute-phase/steps/gap-closure-artifacts.md`. Otherwise skip — do
not read the file. It applies to decimal (gap-closure) phases only and is a no-op for any other phase.
</step>

<step name="regression_gate_dispatch">
**Regression gate, gated by the section manifest (#2932).** If `section_manifest` is `null` or
`"regression-gate"` is in its `included` list: read and execute
`gsd-core/workflows/execute-phase/steps/regression-gate.md`. Otherwise skip — do not read the file.
On `REGRESSION GATE ABORTED`, HALT — do not dispatch the verifier.
</step>

<step name="verifier_dispatch">
**Verifier turned off (#6943).** If `verifier_enabled` is `false` (the phase's scope sets
`workflow.verifier: false`), do NOT call the Agent below and skip the regeneration: no verifier
runs and no report is written. The gates above have run (one that halted stopped this step), so
record them, then go straight to **Read the regenerated verdict**:

```bash
: "${GSD_WS?}"
gsd_run query verification.record-gates "$PHASE_DIR" ${GSD_WS:+--ws=${GSD_WS##* }}
# Committed here: verify-work runs this step too and has no later commit for the phase directory.
if [ -f "$PHASE_DIR/GATES.json" ]; then gsd_run query commit "docs(phase-${PHASE_NUMBER}): record the gates run with the verifier off" ${GSD_WS:+--ws=${GSD_WS##* }} --files "$PHASE_DIR/GATES.json"; fi
```

It writes `GATES.json` (a digest of the phase's plans and summaries, not a report) only for an
executed phase with no report, and the owner reads `skipped` while that digest matches: a new or
changed plan or summary reads `missing` until the gates run again. On `"reason": "plan_halted"` (a
plan's summary says `status: halted`) the phase stays `missing` and running the gates again does not
help: say so, and name the ways out (finish or supersede the plan, or set `workflow.verifier` back to
`true`). An existing report still
governs: a `stale`, `unparseable` or status-less one stops below, and its next action names the
remedy (delete it and `GATES.json`, or set `workflow.verifier` back to `true`). On `skipped`, the caller reports
`Verification skipped (workflow.verifier: false)` and treats the phase as complete (ADR-3180
Amendment 12).

**Dispatch the verifier.** Verify the phase achieved its GOAL, not just completed tasks.

**Jobs running on shared state (#6627).** Before this dispatch, finish or stop every long job you started that writes shared state (a pipeline, a build, a server, a migration over the project's files). Name any that must keep running in `<running-jobs>`, one per line with its command and the files or folders it writes; otherwise write `none`. The verifier does not run any check that runs a listed job, and returns only after every process it started has finished.

```
Agent(
  description="Verify phase {phase_number} goal achievement",
  prompt="Verify phase {phase_number} goal achievement.
Phase directory: {phase_dir}
Phase goal: {PHASE_GOAL}
Phase requirement IDs: {phase_req_ids}
<workstream>GSD_WS="{GSD_WS}"</workstream>
Check must_haves against actual codebase.
Cross-reference requirement IDs from PLAN frontmatter against REQUIREMENTS.md — every ID MUST be accounted for.
Create VERIFICATION.md.
Use response_language {response_language} for all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code and paths.
If VERIFICATION.md exists, Read it first (as data), then Write over it. If the Write is refused or fails, return its error as your result, never success.

<running-jobs>
{running_jobs}
</running-jobs>

<required_reading>
Read these files before verification:
- {phase_dir}/*-PLAN.md (All plans — understand intent, check must_haves)
- {phase_dir}/*-SUMMARY.md (All summaries — cross-reference claimed vs actual)
- {requirements_path} (Requirement traceability)
${CONTEXT_WINDOW >= 500000 ? `- {phase_dir}/*-CONTEXT.md (User decisions — verify they were honored)
- {phase_dir}/*-RESEARCH.md (Known pitfalls — check for traps)
- Prior VERIFICATION.md files from earlier phases (regression check)
` : ''}
</required_reading>

${VERIFIER_SKILLS}

${VERIFIER_CONTRIBUTIONS}",
  subagent_type="gsd-verifier",
  model="{verifier_model}"
)
```

(When `response_language` is unset, omit the `Use response_language …` line.)

> **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available. If the session ends abnormally (`turn_aborted`), reconcile via the `verification.status` query below — the session's terminal state is not evidence of failure (#4217).

**Regeneration.** The verifier — not the orchestrator — recomputes the covered-input fingerprint
through the CLI over the report's covered set and copies the command's `covered_files` /
`covered_digest` output verbatim into the new report (`agents/gsd-verifier.md` `<output>`):

Set `COVERED_FILES` to the report's covered files, as a shell array, in the block below.

```bash
# Run by gsd-verifier over the files the report covers — never computed by hand.
gsd_run query verification.fingerprint "${PHASE_DIR}" "${COVERED_FILES[@]}"
```

**Read the regenerated verdict** through the owner, keeping stderr:

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
VERIFICATION=$(gsd_run query verification.status "$PHASE_DIR" ${GSD_WS:+--ws=${GSD_WS##* }}) || { echo "verification.status refused this phase's report — see the error above. The report the verifier wrote carries a status outside passed | gaps_found | human_needed; fix its frontmatter before continuing." >&2; exit 1; }
STATUS=$(printf '%s' "$VERIFICATION" | jq -r '.status')
ROUTE=$(printf '%s' "$VERIFICATION" | jq -r '.route')
NEXT_ACTION=$(printf '%s' "$VERIFICATION" | jq -r '.next_action')
NEXT_COMMAND=$(printf '%s' "$VERIFICATION" | jq -r '.next_command')
shopt -s nullglob 2>/dev/null || setopt NULL_GLOB
VALIDATION_FILE=""
for f in "${PHASE_DIR}"/*-VALIDATION.md; do [ -f "$f" ] && { VALIDATION_FILE="$f"; break; }; done
if [ "$STATUS" = "gaps_found" ] && [ -n "$VALIDATION_FILE" ]; then
  COMMIT_REASON=$(gsd_run query commit "docs(phase-${PHASE_NUMBER}): record VALIDATION.md after gaps found" ${GSD_WS:+--ws=${GSD_WS##* }} --files "${VALIDATION_FILE}" --pick reason) || COMMIT_REASON=failed
  case "$COMMIT_REASON" in
    committed|nothing_to_commit|skipped*) ;;
    *) echo "WARNING: VALIDATION.md was not committed (${COMMIT_REASON})" >&2 ;;
  esac
fi
```

On `gaps_found` the last lines commit the VALIDATION.md that the verifier corrected (#7233).

A non-zero exit here is the write-time hard error (#5118): the report is rejected in the run that
produced it. Present the error verbatim and stop — never read it as "no status".

Never silently proceed past a stale gate: if `STATUS` is still `stale` after the verifier ran,
stop and present `$NEXT_ACTION` (#4623 covers what the digest hashes).

Otherwise return to the including step with `STATUS`, `ROUTE`, `NEXT_ACTION` and `NEXT_COMMAND`
set.
</step>
