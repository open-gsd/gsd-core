---
name: gsd-forensics
description: "Run a post-mortem investigation on failed GSD workflows to diagnose root causes."
---
Invoke this Pi skill with `/skill:gsd-forensics`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Investigate failures during a GSD workflow execution. This command analyzes git history, `.planning/` artifacts, and file system state to detect anomalies and generate a structured diagnostic report.

- **Purpose:** Diagnose failed or stuck workflows so the user can understand the root cause and take corrective action.
- **Output:** Save a forensic report to `.planning/forensics/`, present it inline, and optionally offer GitHub issue creation.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/forensics.md
</execution_context>

<context>
**Data sources:**
- `git log`: Recent commits, patterns, and time gaps.
- `git status` and `git diff -- ':/' ':(top,exclude,glob)**/.planning/**/config.json*'`: Uncommitted work and conflicts.
- `{planning_root}/STATE.md`: Current position and session history (`{planning_root}` is the active scope's root from `planning.inspect`).
- `{planning_root}/ROADMAP.md`: Phase scope and progress.
- `{planning_root}/phases/*/`: `PLAN.md`, `SUMMARY.md`, `VERIFICATION.md`, and `CONTEXT.md` files.
- `.planning/reports/SESSION_REPORT.md`: Outcomes from the last session.

**User input:**
- Problem description: see the `<arguments>` block (optional, prompt the user if not provided).
</context>

<process>
Execute the workflow end-to-end.
</process>

<success_criteria>
- Gather evidence from all available data sources.
- Check at least four anomaly types: stuck loops, missing artifacts, abandoned work, and crashes or interruptions.
- Write a structured forensic report to `.planning/forensics/report-{timestamp}.md`.
- Present the report inline with findings, anomalies, and recommendations.
- Offer interactive investigation for deeper analysis.
- Offer GitHub issue creation if actionable findings exist.
</success_criteria>

<critical_rules>
- **Read-only investigation:** Do not modify project source files during forensics. Only write the forensic report and update `STATE.md` session tracking.
- **Redact sensitive data:** Strip absolute paths, API keys, and tokens from reports and issues.
- **Ground findings in evidence:** Every anomaly must cite specific commits, files, or state data.
- **No speculation without evidence:** If data is insufficient, state that clearly rather than fabricating root causes.
</critical_rules>
