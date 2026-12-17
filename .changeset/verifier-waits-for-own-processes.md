---
type: Fixed
pr: 0
---
**The verifier no longer returns a verdict while a test run it started is still going, or runs a job the orchestrator said is already running** — a suite that outlived its tool call kept running after the verifier returned `passed`, the phase was marked done, and the run later turned the result into `gaps_found`; a test that ran the orchestrator's in-flight pipeline started it a second time over the same files. The verifier now waits for every process it started or stops it and reports that check as not run, and a job named in the new `<running-jobs>` block of the execute-phase, quick and quick-batch verifier prompts covers every test or command that runs it; the status values are unchanged.
