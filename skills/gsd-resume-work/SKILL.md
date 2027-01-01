---
name: gsd-resume-work
description: "Restore full context and resume work from a previous session."
allowed-tools:
  - Read
  - Bash
  - Grep
  - Write
  - AskUserQuestion
  - SlashCommand
---


<objective>
Restore the complete project context and resume work seamlessly from the previous session.

This command routes to the `resume-project` workflow, which handles:

- Loading `STATE.md` (or reconstructing it if missing)
- Claiming this session's handoff by atomic rename (`--role <text>` as the last argument resumes that role's pause, and a second session finds none)
- Detecting checkpoints (`.continue-here` files)
- Detecting incomplete work (`PLAN` without a completion record: no `SUMMARY`, or `status: blocked`)
- Presenting current status
- Routing to the context-aware next action
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/resume-project.md
</execution_context>

<process>
Execute end-to-end.
</process>
