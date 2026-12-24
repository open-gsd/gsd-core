---
id: 17
title: Post-Execution Verification
group: Quality Assurance Features
---

**Purpose:** Automated check that the codebase delivers what the phase promised.

**Requirements:**
- REQ-POSTVER-01: System MUST check against phase goals, not just task completion
- REQ-POSTVER-02: System MUST produce VERIFICATION.md with pass/fail analysis
- REQ-POSTVER-03: System MUST log issues for `/gsd-verify-work` to address
- REQ-POSTVER-04: System MUST be disableable via `workflow.verifier: false`

**Disabled behavior:** With `false`, execute-phase skips the gsd-verifier dispatch (the security, code-review, close-parent and regression gates still run) and, once they have, records them in the phase's `GATES.json`. `verification.status` then reads `skipped` for that executed phase with no VERIFICATION.md, and `skipped` completes the phase. A gate that halted, a new plan or a re-executed summary leaves no matching record, so the phase reads `missing` until execute-phase runs the gates again. A phase with a halted plan (`status: halted` in its SUMMARY.md) cannot complete while the verifier is off: finish or supersede the plan, or turn the verifier back on. The regression gate of a later phase takes a phase with a `GATES.json` as it takes one with a VERIFICATION.md, and finds its test files through its SUMMARY files; that holds after the verifier is turned back on. An existing VERIFICATION.md still governs. Only an explicit `false` disables it (#6943). The toggle is read from the config of the workstream or project that holds the phase, whichever scope the command runs in. A stale VERIFICATION.md stays stale while the verifier is off, and its next action says to remove it, with any `GATES.json` beside it, or turn the verifier back on: a record written before the report still matches the plans, so removing the report alone reads `skipped` without rerunning the gates. A `gaps_found` VERIFICATION.md names the same remedy, for when its gaps are closed.

**Turning it back on:** Setting `workflow.verifier` to `true` returns every phase that read `skipped` to `missing`, so it is incomplete again even when the roadmap marks it done, and autonomous queues it. Running execute-phase on it reruns the gates and the verifier; no plan runs again.
