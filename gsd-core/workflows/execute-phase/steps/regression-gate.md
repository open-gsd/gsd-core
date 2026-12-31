Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

<step name="regression_gate">
Run prior phases' test suites to catch cross-phase regressions BEFORE verification.

**Skip if:** This is the first phase (no prior phases), or no prior VERIFICATION.md files exist.

**Step 1: Discover prior phases' test files**
```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# gsd-handoff:begin regression-files-reset
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "${TMPDIR:-/tmp}/gsd-$(pwd | cksum | cut -d' ' -f1)"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
rm -f "$_GSD_HANDOFF/regression-files"  # a list left by an earlier run must never reach this gate (#4915)
# gsd-handoff:end regression-files-reset
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root) || exit
: "${PLANNING_ROOT:?}"
# #6813: write this phase's number in place of {phase_number}. The current phase is excluded by its resolved
# directory, never by a pattern on its number. A decimal phase (03.1 after 03) is a phase of its own, as in
# init's has-prior-phases check, so it is kept.
PHASE_NUMBER="{phase_number}"
PROJECT_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.cwd) || exit
PHASE_REL=$(gsd_run query find-phase ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_NUMBER}" --pick directory) || exit
PHASE_DIR="${PROJECT_ROOT}/${PHASE_REL}"
[ -n "$PHASE_REL" ] && [ -d "$PHASE_DIR" ] || { echo "ERROR: phase ${PHASE_NUMBER} does not resolve to exactly one phase directory; check the phase number with: gsd_run query find-phase ${GSD_WS:+--ws=${GSD_WS##* } }${PHASE_NUMBER}" >&2; exit 1; }
# Find all VERIFICATION.md files from prior phases in current milestone. The shell expands the pattern, so no name is
# split, and `|| :` keeps the search's status from deciding this block's exit status, which only the lookups above may
# fail.
PRIOR_VERIFICATIONS=$(shopt -s nullglob dotglob 2>/dev/null || setopt NULL_GLOB GLOB_DOTS; for f in "${PLANNING_ROOT}"/phases/*-VERIFICATION.md "${PLANNING_ROOT}"/phases/*/*-VERIFICATION.md; do case "$f" in (*/phases/.removing-*|*/phases/.removed-*) continue ;; esac; if [ -e "$f" ] && ! [ "${f%/*}" -ef "$PHASE_DIR" ]; then printf '%s\n' "$f"; fi; done || :)
```

If this block exits non-zero, HALT: the regression set could not be determined, which is not "no prior phases". Do not proceed to verification.

**Step 2: Extract test file lists from prior verifications**

For each VERIFICATION.md found, look for test file references:
- Lines containing `test`, `spec`, or `__tests__` paths
- The "Test Suite" or "Automated Checks" section
- File patterns from `key-files.created` in corresponding SUMMARY.md files that match `*.test.*` or `*.spec.*`

Write all unique test file paths to the handoff file, one path per line (#4915). Each fenced
`bash` block is dispatched as its own shell, so a shell variable assigned here would never reach
`regression-gate-run.md` — the file is the hand-off. Replace the example lines with the real paths;
write none when no test file was found:

```bash
# gsd-handoff:begin regression-files-write
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "${TMPDIR:-/tmp}/gsd-$(pwd | cksum | cut -d' ' -f1)"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
cat > "$_GSD_HANDOFF/regression-files" <<'GSD_REGRESSION_FILES'
tests/test_example_one.py
tests/test_example_two.py
GSD_REGRESSION_FILES
# gsd-handoff:end regression-files-write
```

**Step 3: Run regression tests (if any found)** — Read and execute `gsd-core/workflows/execute-phase/steps/regression-gate-run.md`. It resolves the project test command, normalizes it to a one-shot form (defeating vitest/jest watch mode via the shared `normalize-test-command` helper), runs it under `workflow.test_gate_timeout`, and aborts on timeout with a watch-mode hint (#1857). On `REGRESSION GATE ABORTED` (exit 124), HALT — do not proceed to verification.

**Step 4: Report results**

If all tests pass:
```
✓ Regression gate: {N} prior-phase test files passed — no regressions detected
```
→ Proceed to verify_phase_goal

If any tests fail:
```
## ⚠ Cross-Phase Regression Detected

Phase {X} execution may have broken functionality from prior phases.

| Test File | Phase | Status | Detail |
|-----------|-------|--------|--------|
| {file} | {origin_phase} | FAILED | {first_failure_line} |

Options:
1. Fix regressions before verification (recommended)
2. Continue to verification anyway (regressions will compound)
3. Abort phase — roll back and re-plan
```

If `TEXT_MODE` is true, present as a plain-text numbered list and ask the user to type their choice number. Otherwise, use AskUserQuestion to present the options.
</step>
