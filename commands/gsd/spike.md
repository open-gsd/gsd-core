---
name: gsd:spike
description: Explore an idea through focused experiments, or propose next spikes in frontier mode.
argument-hint: "[idea to validate] [--quick] [--text] [--wrap-up] or [frontier]"
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Grep
  - Glob
  - AskUserQuestion
  - WebSearch
  - WebFetch
  - mcp__context7__resolve-library-id
  - mcp__context7__query-docs
requires: []
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Explore an idea through focused experiments to test the pieces of a future application, validate feasibility, and produce verified knowledge for the main build. Spikes live in `.planning/spikes/` and integrate with GSD commit patterns, state tracking, and handoff workflows.

Two modes:
- **Idea mode** (default): describe an idea to spike.
- **Frontier mode** (no argument or `frontier`): analyze the existing spike landscape and propose integration and frontier spikes.

Prior new-project setup is not required; `.planning/spikes/` is created automatically if needed.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/spike.md
@~/.claude/gsd-core/workflows/spike-wrap-up.md
@~/.claude/gsd-core/references/ui-brand.md
</execution_context>

<runtime_note>
**Copilot (VS Code):** Use `vscode_askquestions` wherever this workflow calls `AskUserQuestion`.
</runtime_note>

<context>
Idea: the `<arguments>` block.

**Available flags:**
- `--quick`: Skip decomposition and alignment, and proceed directly to building. Use this when you already know what to spike.
- `--text`: Use plain-text numbered lists instead of `AskUserQuestion` (for non-Claude runtimes).
- `--wrap-up`: Package spike findings into a persistent project skill for future build conversations. Runs the `spike-wrap-up` workflow.
</context>

<process>
Parse the first token of the `<arguments>` block:
- If it is `--wrap-up`, strip the flag and execute the `spike-wrap-up` workflow.
- Otherwise, pass the entire `<arguments>` block as the idea to the `spike` workflow and execute it end-to-end.

Preserve all workflow gates (prior spike check, decomposition, research, risk ordering, observability assessment, verification, MANIFEST updates, and commit patterns).
</process>
