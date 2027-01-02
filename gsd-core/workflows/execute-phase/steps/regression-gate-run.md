Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

# Step: regression_gate_run

Run the prior-phase test command one-shot, bounded by a timeout, so a
watch-mode runner (vitest defaults to watch in a TTY; jest `--watch`) cannot
hang this gate forever (#1857). The verb `check regression-gate` resolves
the command, normalizes it to a one-shot form with the shared
`normalize-test-command` helper, and bounds it with
`workflow.test_gate_timeout`.

Write the run id of the caller for `{run}`.

```bash
command -v gsd_exec >/dev/null 2>&1 || { echo "ERROR: gsd_exec is not defined here: no test ran" >&2; exit 1; }
gsd_exec check regression-gate --run {run}
```

**If the block prints `is not defined here`:** no test ran. HALT and report the error, also with `onError: skip`.

**On an answer with `exit_code` 124 (`REGRESSION GATE ABORTED`):** HALT — do not proceed to verification. The runner did not exit within the budget (watch/dev mode is the likely cause). Surface the watch-mode cause and the recovery options; never silently continue.

**On an answer with `block` true and `exit_code` other than 124:** tests failed. Apply the "If any tests fail" part of `execute-phase/steps/regression-gate.md`.

**On an answer with `block` false:** the gate passed. A status of 0 includes the case with no command to run.
