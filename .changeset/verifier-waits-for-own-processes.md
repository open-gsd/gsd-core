---
type: Fixed
pr: 7390
---
**The verifier no longer returns a verdict while a test run it started is still going, or starts a job the orchestrator said is already running** — a suite could outlive its tool call and keep running after the verifier returned `passed`, so the phase was marked done before the run turned up a real gap. A test could also start the orchestrator's in-flight pipeline a second time over the same files. The verifier now waits for each process it started, or stops it and reports that check as not run. A job named in the new `<running-jobs>` block of the execute-phase, quick and quick-batch verifier prompts covers every spot-check, test, probe or command that runs it. The status values are unchanged.
