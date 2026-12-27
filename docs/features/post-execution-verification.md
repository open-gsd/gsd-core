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
- REQ-POSTVER-05: Verifier independence MUST mean both a separate context and a separate model; under a Claude Code session advisor, subagents share the advisor model, so context independence MUST hold while model diversity MUST be documented as not guaranteed unless the advisor is turned off (`/advisor off`, remove `advisorModel`, or `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`)
