---
name: gsd-resume-work
description: "Resume work from previous session with full context restoration"
allowed-tools:
  - Read
  - Bash
  - Grep
  - Write
  - AskUserQuestion
  - SlashCommand
---


<objective>
Restore complete project context and resume work seamlessly from previous session.

Routes to the resume-project workflow which handles:

- STATE.md loading (or reconstruction if missing)
- Claiming this session's handoff by atomic rename (`--role <text>` as the last argument resumes that role's pause; a second session finds none)
- Checkpoint detection (.continue-here files)
- Incomplete work detection (PLAN without a completion record: no SUMMARY, or `status: blocked`)
- Status presentation
- Context-aware next action routing
  </objective>

<execution_context>
@~/.claude/gsd-core/workflows/resume-project.md
</execution_context>

<process>
Execute end-to-end.
</process>
