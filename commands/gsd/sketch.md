---
name: gsd:sketch
description: Sketch UI and design ideas with throwaway HTML mockups, or propose next sketches in frontier mode.
argument-hint: "[design idea to explore] [--quick] [--text] [--wrap-up] or [frontier]"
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
requires: [spike]
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Explore design directions through throwaway HTML mockups before committing to implementation. Each sketch produces two to three variants for comparison. Sketches live in `.planning/sketches/` and integrate with GSD commit patterns, state tracking, and handoff workflows. This command loads spike findings to ground mockups in real data shapes and validated interaction patterns.

Two modes:
- **Idea mode** (default): describe a design idea to sketch.
- **Frontier mode** (no argument or `frontier`): analyze the existing sketch landscape and propose consistency and frontier sketches.

Prior new-project setup is not required. `.planning/sketches/` is created automatically if needed.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/sketch.md
@~/.claude/gsd-core/workflows/sketch-wrap-up.md
@~/.claude/gsd-core/references/ui-brand.md
@~/.claude/gsd-core/references/sketch-theme-system.md
@~/.claude/gsd-core/references/sketch-interactivity.md
@~/.claude/gsd-core/references/sketch-tooling.md
@~/.claude/gsd-core/references/sketch-variant-patterns.md
</execution_context>

<runtime_note>
**Copilot (VS Code):** Use `vscode_askquestions` wherever this workflow calls `AskUserQuestion`.
</runtime_note>

<context>
Design idea: the `<arguments>` block.

**Available flags:**
- `--quick`: Skip mood and direction intake and proceed directly to decomposition and building. Use this when the design direction is already clear.
- `--wrap-up`: Package sketch design findings into a persistent project skill for future build conversations. Runs the `sketch-wrap-up` workflow.
</context>

<process>
Parse the first token of the `<arguments>` block:
- If it is `--wrap-up`, strip the flag and execute the `sketch-wrap-up` workflow end-to-end.
- Otherwise, execute the `sketch` workflow end-to-end.

Preserve all workflow gates (intake, decomposition, target stack research, variant evaluation, MANIFEST updates, and commit patterns).
</process>
