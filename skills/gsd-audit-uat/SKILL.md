---
name: gsd-audit-uat
description: "Cross-phase audit of all outstanding UAT and verification items"
allowed-tools:
  - Read
  - Glob
  - Grep
  - Bash
---

<objective>
Scan all phases for pending, skipped, blocked, and `human_needed` UAT items. Cross-reference those items against the codebase to detect stale documentation, and produce a prioritized human test plan.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/audit-uat.md
</execution_context>

<context>
Core planning files are loaded inside the workflow via the CLI.

**Scope:**
- Glob: `{planning_root}/phases/*/*-UAT.md`, where `{planning_root}` is the active scope's root from `planning.inspect`.
- Glob: `{planning_root}/phases/*/*-VERIFICATION.md`
- Archive (also scanned with the same two patterns inside each phase directory): `{planning_root}/milestones/v*-phases/*/` and `{planning_root}/milestones/ws-*/phases/*/`, along with `.planning/workstreams/<name>/milestones/v*-phases/*/` and `.planning/workstreams/<name>/milestones/ws-*/phases/*/` for every workstream.
</context>
