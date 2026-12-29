---
name: gsd:thread
description: Manage persistent context threads for cross-session work.
argument-hint: "[list [--open | --resolved] | close <slug> | status <slug> | name | description]"
allowed-tools:
  - Read
  - Write
  - Bash
  - Grep
requires: [phase]
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Create, list, close, or resume persistent context threads. Threads are lightweight cross-session knowledge stores for work that spans multiple sessions but does not belong to any specific phase.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/thread.md
</execution_context>

<process>
Execute the workflow end-to-end.
</process>
