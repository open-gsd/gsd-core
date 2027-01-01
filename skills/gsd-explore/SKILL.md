---
name: gsd-explore
description: "Guide open-ended Socratic ideation before committing ideas to plans."
allowed-tools:
  - Read
  - Write
  - Bash
  - Grep
  - Glob
  - Agent
  - AskUserQuestion
---

<objective>
Conduct an open-ended Socratic ideation session. Guide the developer through exploring an idea using probing questions, and optionally spawn research. Route outputs to the appropriate GSD artifacts (notes, todos, seeds, research questions, requirements, or new phases).

This command accepts an optional topic argument, such as `/gsd-explore authentication strategy`.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/explore.md
</execution_context>

<process>
Execute the workflow end-to-end.
</process>
