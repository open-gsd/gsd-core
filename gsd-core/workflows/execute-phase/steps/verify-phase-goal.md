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

**Inputs — one bundle for both callers.** The `init.execute-phase` bundle of the caller (execute-phase loaded it in
`initialize`, and verify-work loads it before it includes this file). From it: `phase_dir`, `phase_number`,
`verifier_model`, `phase_req_ids`, `requirements_path`, `context_window`, `section_manifest`, `response_language`.
`CONTEXT_WINDOW` in the dispatch below is `context_window` of that bundle. In each block, write the run id of the
caller for `{run}`, and the fields of the bundle for `{phase_dir}` and `{phase_number}`.

The phase goal is the `goal` field that the block below prints for this phase (`PHASE_GOAL`). It is empty when
ROADMAP.md has no such phase (`found` is false). Use the same value for both callers, never one that the model
resolves itself:

```bash
gsd_run query roadmap.get-phase @run:phase --run {run}
```

The verifier agent skills. The output is `${VERIFIER_SKILLS}`:

```bash
gsd_run agent-skills gsd-verifier --run {run}
```

Skip the next block when `TDD_MODE` is already set:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
[ -n "${TDD_MODE:-}" ] || TDD_MODE=$(gsd_run loop render-hooks execute:post ${GSD_WS:+--ws=${GSD_WS##* }} --active-cap tdd) || exit
```

The capability rules for the verifier. The output is `${VERIFIER_CONTRIBUTIONS}`:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
# #5984: capability rules addressed to this verifier (active `contribution` hooks, `into: verifier`, at execute:post). Advisory: any failure leaves the prompt without them and never blocks verification.
# Hooks with kind == "contribution" reach an agent through that role's landing site: into: verifier here (#5984), into: code-reviewer in the review workflows (#4790).
VERIFIER_HOOKS_JSON=$(gsd_run loop render-hooks execute:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw) || { echo "⚠ render-hooks failed; verification goes on without the capability rules" >&2; VERIFIER_HOOKS_JSON=unavailable; }
if [[ "$VERIFIER_HOOKS_JSON" == @file:* ]]; then VERIFIER_HOOKS_JSON=$(cat "${VERIFIER_HOOKS_JSON#@file:}" 2>/dev/null || true); fi
# A literal closing tag inside a fragment is escaped so third-party text cannot end the block early.
VERIFIER_CONTRIBUTIONS=$(printf '%s' "$VERIFIER_HOOKS_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const h=(JSON.parse(s).activeHooks||[]).filter(x=>x&&x.kind==="contribution"&&x.into==="verifier"&&x.fragment&&typeof x.fragment.inline==="string"&&x.fragment.inline!=="").map(x=>x.fragment.inline.split("</capability_verifier_rules>").join("<"+String.fromCharCode(92)+"/capability_verifier_rules>"));if(h.length)process.stdout.write("<capability_verifier_rules>\n"+h.join("\n\n")+"\n</capability_verifier_rules>")}catch(e){}})' 2>/dev/null || true)
printf '%s\n' "$VERIFIER_CONTRIBUTIONS"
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
VERIFY_POST_HOOKS_JSON=$(gsd_run loop render-hooks verify:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw) || exit
SECURITY_FILE=$(ls "{phase_dir}"/*-SECURITY.md 2>/dev/null | head -1)
printf 'SECURITY_FILE=%s\n' "$SECURITY_FILE"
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
[ -n "${EXECUTE_POST_HOOKS_JSON:-}" ] || EXECUTE_POST_HOOKS_JSON=$(gsd_run loop render-hooks execute:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw) || exit
```

Dispatch `kind == "step"` hooks per @~/.claude/gsd-core/references/loop-hook-dispatch.md. `ref.skill == "code-review"`:

If no active code-review step hook exists: display "Code review skipped (code-review capability inactive)" and proceed to gate dispatch.

**Invoke review:**
```
Skill(skill="gsd-${ref.skill}", args="${PHASE_NUMBER}${GSD_WS:+ ${GSD_WS}}")
```

**Report the review, and record what happened to each finding.** Read and execute `gsd-core/workflows/execute-phase/steps/code-review-disposition.md`.
It parses REVIEW.md's frontmatter and states the per-severity counts. It writes
`<NN>-REVIEW-DISPOSITION.md` — one row per finding, defaulting to `open` — so a triaged finding is
distinguishable downstream from a forgotten one. It needs only `phase_dir` and `phase_number`, and is
advisory throughout: it never blocks.

**Error handling:** If the Skill invocation fails or throws, catch the error, display "Code review encountered an error (non-blocking): {error}" and proceed to gate dispatch. Review failures must never block execution.

**Execute:post gate hook dispatch.** After code review, dispatch all active gate hooks from `EXECUTE_POST_HOOKS_JSON` where `kind == "gate"`. ⚠ **Validate `check` before shell use** (third-party manifest input; wherever `${hook.check.query}` appears, write the dot-normalized query, each `.` as `-`, and validate and pass that same value) — `loop-hook-dispatch.md` § `gate`. For a `check.query` gate run:

```bash
setopt SH_WORD_SPLIT 2>/dev/null || :
hook_check_query='{hook.check.query}'
PHASE_NUMBER='{phase_number}'
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: the gate did not run" >&2; exit 1; }
GATE_RESULT=$(gsd_run check ${hook_check_query} "${PHASE_NUMBER}" --raw --run {run}) && CHECK_EXIT=0 || CHECK_EXIT=$?
```

For a `predicate` gate (ADR-2008 / #2008) run the block below. The verb reads the predicate from the capability
registry and takes the phase values from the run. Validate `{hook.capId}` before shell use in the same way.

```bash
command -v gsd_exec >/dev/null 2>&1 || { echo "ERROR: gsd_exec is not defined here: the gate did not run" >&2; exit 1; }
GATE_RESULT=$(gsd_exec check hook-gate --point execute:post --cap '{hook.capId}' --run {run}) && CHECK_EXIT=0 || CHECK_EXIT=$?
```

`${hook_check_query}` is deliberately left unquoted: it is a multi-word query (verb plus flags) that must split into words, which the first line arranges also for zsh. It is safe only because it is charset-validated first per `loop-hook-dispatch.md` § `gate`.

A gate block that prints `is not defined here` halts the phase, also with `onError: skip`.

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

```text
# Run by gsd-verifier over the files the report covers — never computed by hand.
gsd_run query verification.fingerprint "${PHASE_DIR}" "${COVERED_FILES[@]}"
```

**Read the regenerated verdict** through the owner, keeping stderr:

```bash
gsd_run query verification.status {phase_dir} --run {run}
```

The answer gives `status` (`STATUS`), `route` (`ROUTE`), `next_action` (`NEXT_ACTION`) and `next_command`
(`NEXT_COMMAND`).

A non-zero exit here is the write-time hard error (#5118). The report is rejected in the run that
produced it, because it carries a status outside passed | gaps_found | human_needed. Present the error verbatim and
stop — never read it as "no status". Fix the frontmatter of the report before you continue.

When `status` is `gaps_found` and the phase folder has a `*-VALIDATION.md` file, commit the file that the verifier
corrected (#7233):

```bash
gsd_run query commit "docs(phase-{phase_number}): record VALIDATION.md after gaps found" --run {run} --files {phase_dir}/*-VALIDATION.md
```

A warning is a `reason` other than `committed`, `nothing_to_commit` or `skipped*`. A failed call is also a warning:
tell the user that VALIDATION.md was not committed.

Never silently proceed past a stale gate: if `STATUS` is still `stale` after the verifier ran,
stop and present `$NEXT_ACTION` (#4623 covers what the digest hashes).

Otherwise return to the including step with `STATUS`, `ROUTE`, `NEXT_ACTION` and `NEXT_COMMAND`
set.
</step>
