---
name: gsd:execute-phase
description: Execute all plans in a phase using SDD and dependency-aware wave parallelization.
argument-hint: '<phase-number> [--wave N] [--gaps-only] [--interactive] [--tdd] [--force-mvp-gate "<reason>"]'
effort: max
allowed-tools:
  - Read
  - Write
  - Edit
  - Glob
  - Grep
  - Bash
  - Agent
  - TodoWrite
  - AskUserQuestion
requires: [phase, verify-work]
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Execute all plans in a phase using wave-based parallel execution.

Keep the orchestrator lightweight: discover plans, analyze dependencies, group them into waves, spawn subagents, and collect results. Each subagent loads the full execute-plan context and handles its own plan.

Optional wave filter:
- `--wave N` executes only Wave `N` for pacing, quota management, or staged rollout.
- Phase verification and completion occur only when no incomplete plans remain after the selected wave finishes.

Flag handling rule:
- The optional flags documented below are available behaviors, not implied active behaviors.
- A flag is active only when its literal token appears in the `<arguments>` block.
- If a documented flag is absent from the `<arguments>` block, treat it as inactive.

Context budget: approximately 15% for the orchestrator and 100% fresh context per subagent.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/execute-phase.md
@~/.claude/gsd-core/references/ui-brand.md
</execution_context>

<runtime_note>
**Copilot (VS Code):** Use `vscode_askquestions` wherever this workflow calls `AskUserQuestion`. They are equivalent: `vscode_askquestions` is the VS Code Copilot implementation of the same interactive question API.
</runtime_note>

<context>
Phase: see the `<arguments>` block.

**Available optional flags (documentation only — not automatically active):**
- `--wave N`: Execute only Wave `N` in the phase. Use this option to pace execution or stay within usage limits.
- `--gaps-only`: Execute only gap-closure plans (plans with `gap_closure: true` in frontmatter). Use this option after `verify-work` creates fix plans.
- `--interactive`: Execute plans sequentially inline without subagents, using user checkpoints between tasks. This mode uses fewer tokens in a pair-programming style and is best suited for small phases, bug fixes, and verification gaps.
- `--force-mvp-gate "<reason>"`: Record an attributed TDD deviation acceptance for the phase's TDD review violations, then re-run the review. This writes one `deviations:` entry per violating plan in `<phase-dir>/TDD-DEVIATIONS.md`. The reason value is required. See `gsd-core/workflows/execute-phase/steps/verify-phase-goal.md`.

**Active flags must be derived from the `<arguments>` block:**
- `--wave N` is active only if the literal `--wave` token is present in the `<arguments>` block.
- `--gaps-only` is active only if the literal `--gaps-only` token is present in the `<arguments>` block.
- `--interactive` is active only if the literal `--interactive` token is present in the `<arguments>` block.
- `--force-mvp-gate "<reason>"` is active only if the literal `--force-mvp-gate` token is present in the `<arguments>` block.
- If none of these tokens appear, run the standard full-phase execution flow with no flag-specific filtering.
- Do not infer that a flag is active just because it is documented in this prompt.

Context files are resolved inside the workflow via `gsd-tools query init.execute-phase` and per-subagent `<required_reading>` blocks.
</context>

<process>
Execute the workflow end-to-end.
Preserve all workflow gates (wave execution, checkpoint handling, verification, state updates, and routing).
</process>
