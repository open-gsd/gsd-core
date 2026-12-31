---
name: gsd:secure-phase
description: Retroactively verify threat mitigations for a completed phase.
argument-hint: "[phase number]"
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Glob
  - Grep
  - Agent
  - AskUserQuestion
requires: [phase]
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Verify threat mitigations for a completed phase. Three states are handled:
- (A) `SECURITY.md` exists: audit and verify the mitigations.
- (B) `SECURITY.md` does not exist, and a `PLAN.md` with a threat model exists: run verification from the artifacts.
- (C) The phase has not been executed: exit with guidance.

Output: an updated `SECURITY.md`.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/secure-phase.md
</execution_context>

<context>
Phase: read from the `<arguments>` block (optional, defaults to the last completed phase).
</context>

<process>
Execute end-to-end.
Preserve all workflow gates.
</process>
