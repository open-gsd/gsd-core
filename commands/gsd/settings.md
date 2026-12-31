---
name: gsd:settings
description: Configure GSD workflow toggles and the model profile.
allowed-tools:
  - Read
  - Write
  - Bash
  - Grep
  - AskUserQuestion
requires: [quick]
---

<objective>
Interactively configure GSD workflow agents and the model profile using a multi-question prompt.

This command routes to the `settings` workflow, which handles:
- Ensuring project settings exist
- Reading and parsing current settings
- Presenting an interactive multi-question prompt for the model profile and workflow toggles. See `gsd-core/workflows/settings.md` for the current toggle set (`research`, `plan_check`, `verifier`, drift guard, TDD, code review, worktrees, compact content, and more).
- Merging and writing the configuration
- Displaying a confirmation with quick command references
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/settings.md
</execution_context>

<process>
Execute end-to-end.
</process>
