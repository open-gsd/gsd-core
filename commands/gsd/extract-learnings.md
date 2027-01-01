---
name: gsd:extract-learnings
description: Extract decisions, lessons, patterns, and surprises from completed phase artifacts.
argument-hint: <phase-number>
allowed-tools:
  - Read
  - Write
  - Bash
  - Grep
  - Glob
  - Agent
type: prompt
requires: [phase]
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Extract structured learnings from completed phase artifacts (`PLAN.md`, `SUMMARY.md`, `VERIFICATION.md`, `UAT.md`, and `STATE.md`). Write the output to a `LEARNINGS.md` file that captures decisions, lessons learned, patterns discovered, and surprises encountered.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/extract-learnings.md
</execution_context>

Execute the `extract-learnings` workflow end-to-end.
