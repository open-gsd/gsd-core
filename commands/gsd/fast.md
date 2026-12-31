---
name: gsd:fast
description: Execute a trivial task inline without subagents or planning overhead.
argument-hint: "[--ws <name>] [task description]"
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Grep
  - Glob
requires: [config, quick]
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Execute a trivial task directly in the current context without spawning subagents or generating `PLAN.md` files. This command is intended for tasks too small to justify planning overhead, such as typo fixes, configuration changes, small refactors, forgotten commits, and simple additions.

This command is not a replacement for `/gsd:quick`. Use `/gsd:quick` for any task that requires research, multi-step planning, or verification. Use `/gsd:fast` only for tasks that can be described in one sentence and executed in under two minutes.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/fast.md
</execution_context>

<process>
Execute the workflow end-to-end.
</process>
