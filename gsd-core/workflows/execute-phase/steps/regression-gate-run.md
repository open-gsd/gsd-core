Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

# Step: regression_gate_run

Run the resolved prior-phase test command one-shot, bounded by a timeout, so a
watch-mode runner (vitest defaults to watch in a TTY; jest `--watch`) cannot
hang this gate forever (#1857). Uses the shared `normalize-test-command` helper
— the same one the post-merge gate uses — so the two gate paths cannot drift.

Reads the prior step's test-file list from the handoff file `regression-files` (#4915); a shell variable
cannot carry it, because each fenced `bash` block runs as its own shell.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: this block did not run" >&2; exit 1; }
command -v gsd_exec >/dev/null 2>&1 || { echo "ERROR: gsd_exec is not defined here: no test ran" >&2; exit 1; }
# gsd-handoff:begin regression-files-read
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "${TMPDIR:-/tmp}/gsd-$(pwd | cksum | cut -d' ' -f1)"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
REGRESSION_FILES=""
if [ -s "$_GSD_HANDOFF/regression-files" ]; then
  while IFS= read -r _f; do
    if [ -n "$_f" ]; then REGRESSION_FILES="${REGRESSION_FILES}$(printf '%q ' "$_f")"; fi
  done < "$_GSD_HANDOFF/regression-files"
fi
# gsd-handoff:end regression-files-read
# Resolve test command: configured command > Makefile > language sniff
: "${GSD_WS?}"
REG_TEST_CMD=$(gsd_run query config-get workflow.test_command --default "" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
if [ -z "$REG_TEST_CMD" ]; then
  if [ -f "Makefile" ] && grep -q "^test:" Makefile; then
    REG_TEST_CMD="make test"
  elif [ -f "Justfile" ] || [ -f "justfile" ]; then
    REG_TEST_CMD="just test"
  elif [ -f "package.json" ]; then
    REG_TEST_CMD=$(gsd_run query resolve-package-manager test --cwd .) || exit
    [ -n "$REG_TEST_CMD" ] || REG_TEST_CMD="npm test"
  elif [ -f "Cargo.toml" ]; then
    REG_TEST_CMD="cargo test"
  elif [ -f "go.mod" ]; then
    REG_TEST_CMD="go test ./..."
  elif [ -f "requirements.txt" ] || [ -f "pyproject.toml" ]; then
    # gsd-handoff:begin regression-pytest-arm
    if [ -n "$REGRESSION_FILES" ]; then
      REG_TEST_CMD="python -m pytest -q --tb=short -- ${REGRESSION_FILES}"
    else
      echo "⚠ Regression gate: no prior-phase test files were collected — skipping the scoped pytest run instead of falling back to the full suite."
      REG_TEST_CMD="true"
    fi
    # gsd-handoff:end regression-pytest-arm
  else
    REG_TEST_CMD="true"
  fi
fi
# #1857: normalize to a one-shot form (defeat vitest/jest watch mode) and bound
# with a timeout so a watch-mode runner cannot hang the gate indefinitely.
REG_TEST_CMD=$(gsd_run query normalize-test-command "$REG_TEST_CMD" --cwd .) || exit
TEST_GATE_TIMEOUT=$(gsd_run query config-get workflow.test_gate_timeout --default 600 --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
gsd_exec run-with-timeout "$TEST_GATE_TIMEOUT" -- bash -c "$REG_TEST_CMD" 2>&1
REG_TEST_EXIT=$?
echo "REG_TEST_EXIT=${REG_TEST_EXIT}"
if [ "$REG_TEST_EXIT" -eq 124 ]; then
  echo "✗ REGRESSION GATE ABORTED — test runner did not exit within ${TEST_GATE_TIMEOUT}s, likely stuck in watch/dev mode (e.g. vitest without 'run'). Run tests one-shot (e.g. 'vitest run'), set workflow.test_command, or raise workflow.test_gate_timeout."
fi
```

**If the block prints `is not defined here`:** no test ran. HALT and report the error, also with `onError: skip`.

**On a `REG_TEST_EXIT` other than 0 and 124:** tests failed. Apply the "If any tests fail" part of `execute-phase/steps/regression-gate.md`. A status of 0 includes the case with no command to run.

**On `REG_TEST_EXIT` 124 (`REGRESSION GATE ABORTED`):** HALT — do not proceed to verification. The runner did not exit within the budget (watch/dev mode is the likely cause). Surface the watch-mode cause and the recovery options; never silently continue.
