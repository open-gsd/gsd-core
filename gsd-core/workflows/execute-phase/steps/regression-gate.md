Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

<step name="regression_gate">
Run prior phases' test suites to catch cross-phase regressions BEFORE verification.

**Skip if:** This is the first phase (no prior phases), or no prior VERIFICATION.md files exist.

**Step 1: Discover prior phases' test files**
Write the run id for `{run}`.

```bash
# gsd-handoff:begin regression-files-reset
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "$PWD/.planning/tmp"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
rm -f "$_GSD_HANDOFF/regression-files"  # a list left by an earlier run must never reach this gate (#4915)
# gsd-handoff:end regression-files-reset
gsd_run check prior-verifications --run {run}
```

`verifications` of the answer lists the VERIFICATION.md files of every phase but this one. The verb excludes this
phase by its resolved directory, never by a pattern on its number (#6813). A decimal phase (03.1 after 03) is a phase
of its own, so it is kept.

If this block exits non-zero, HALT: the regression set could not be determined, which is not "no prior phases". Do not proceed to verification.

**Step 2: Extract test file lists from prior verifications**

For each VERIFICATION.md found, look for test file references:
- Lines containing `test`, `spec`, or `__tests__` paths
- The "Test Suite" or "Automated Checks" section
- File patterns from `key-files.created` in corresponding SUMMARY.md files that match `*.test.*` or `*.spec.*`

Write all unique test file paths to the handoff file, one path per line (#4915). Each fenced
`bash` block is dispatched as its own shell, so a shell variable assigned here would never reach
`regression-gate-run.md` — the file is the hand-off. Replace the example lines with the real paths.
Write none when no test file was found. `{random}` is new letters and digits on each call:

```bash
# gsd-handoff:begin regression-files-write
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "$PWD/.planning/tmp"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
cat > "$_GSD_HANDOFF/regression-files" <<'GSD_REGRESSION_FILES_{random}'
tests/test_example_one.py
tests/test_example_two.py
GSD_REGRESSION_FILES_{random}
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
