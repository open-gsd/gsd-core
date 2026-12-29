---
name: gsd:undo
description: "Safely roll back phase or plan commits via git revert with manifest dependency checks."
argument-hint: "--last N | --phase NN | --plan NN-MM"
allowed-tools:
  - Read
  - Bash
  - Glob
  - Grep
  - AskUserQuestion
requires: [phase]
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Perform a safe `git revert` to roll back GSD phase or plan commits using the phase manifest, with dependency checks and a confirmation gate before execution.

Three modes:
- `--last N`: Show recent GSD commits for interactive selection.
- `--phase NN`: Revert all commits for a phase (using the manifest with a `git log` fallback).
- `--plan NN-MM`: Revert all commits for a specific plan.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/undo.md
@~/.claude/gsd-core/references/ui-brand.md
@~/.claude/gsd-core/references/gate-prompts.md
</execution_context>

<context>
Arguments: see the `<arguments>` block above.
</context>

<process>
Execute the workflow end-to-end.
</process>
