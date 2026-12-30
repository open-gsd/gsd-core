---
name: gsd:map-codebase
description: Analyze a codebase with parallel mapper agents to produce .planning/codebase/ documents.
argument-hint: "[--fast [--focus tech|arch|quality|concerns]] [--query <term>|status|diff|refresh] [area]"
allowed-tools:
  - Read
  - Bash
  - Glob
  - Grep
  - Write
  - Agent
requires: [config, new-project, plan-phase, onboard]
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Analyze an existing codebase using parallel `gsd-codebase-mapper` agents to produce structured codebase documents.

Each mapper agent explores a focus area and **writes documents directly** to `.planning/codebase/`. The orchestrator receives only confirmations, keeping context usage minimal.

Output: a `.planning/codebase/` folder containing 7 structured documents about the codebase state.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/map-codebase.md
</execution_context>

<flags>
- **`--fast`**: Lightweight scan mode that spawns one mapper agent instead of four. It accepts an optional `--focus` value: `tech`, `arch`, `quality`, `concerns`, or `tech+arch` (default). This mode is faster and uses less context than the full map.
- **`--query`**: Codebase intelligence query mode. Subcommands are `query <term>`, `status`, `diff`, and `refresh`. This mode requires intelligence to be enabled in configuration (`intel.enabled: true`). It runs inline for `query`, `status`, and `diff`, and spawns an agent for `refresh`.
- **(no flag)**: Full parallel map that spawns 4 mapper agents to produce all 7 codebase documents.
</flags>

<context>
Arguments: see the `<arguments>` block above.

Parse the first token of the `<arguments>` block:
- If it is `--fast`, strip the flag, then read and execute `~/.claude/gsd-core/workflows/scan.md` (passing any remaining arguments, including an optional `--focus`). Load it on demand here. It is deliberately omitted from `<execution_context>` so the common full-map path does not pay for it.
- If it is `--query`, strip the flag and run the `intel` workflow (passing the remaining arguments as the subcommand).
- Otherwise, pass the entire `<arguments>` block as the focus area to the `map-codebase` workflow.

**Load project state if it exists:**
Check for `{planning_root}/STATE.md` to load context if the project is already initialized (`{planning_root}` is the active scope's root from `planning.inspect`).

**When this command can run:**
- Via `/gsd:onboard` for first-time brownfield setup, which creates the codebase map first.
- After `/gsd:new-project` (for greenfield codebases), to update the codebase map as the code evolves.
- At any time to refresh codebase understanding.
</context>

<when_to_use>
**Use `map-codebase` for:**
- Brownfield projects before initialization, to understand the existing code first.
- Refreshing the codebase map after significant changes.
- Refreshing or deepening an onboarded codebase map.
- Before major refactoring, to understand the current state.
- When `STATE.md` references outdated codebase information.

**Skip `map-codebase` for:**
- Greenfield projects with no code yet (there is nothing to map).
- Trivial codebases with fewer than 5 files.
</when_to_use>

<process>
1. Check whether `.planning/codebase/` already exists, and offer to refresh or skip.
2. Create the `.planning/codebase/` directory structure.
3. Spawn 4 parallel `gsd-codebase-mapper` agents:
   - Agent 1 (tech focus): writes `STACK.md` and `INTEGRATIONS.md`.
   - Agent 2 (arch focus): writes `ARCHITECTURE.md` and `STRUCTURE.md`.
   - Agent 3 (quality focus): writes `CONVENTIONS.md` and `TESTING.md`.
   - Agent 4 (concerns focus): writes `CONCERNS.md`.
4. Wait for all agents to complete and collect confirmations (not document contents).
5. Verify that all 7 documents exist with line counts.
6. Commit the codebase map.
7. Check for a Stack, Conventions, or Architecture section of the project instruction file that holds only its placeholder. Count a section only when the matching map document has content. If a section counts, ask whether to fill it (other unedited sections are refreshed, hand edits stay, and uncommitted edits are committed). On yes, refresh and commit. Report the commit result if nothing was committed.
8. Offer next steps (typically `/gsd:onboard`, `/gsd:new-project`, or `/gsd:plan-phase`).
</process>

<success_criteria>
- [ ] `.planning/codebase/` directory created.
- [ ] All 7 codebase documents written by mapper agents.
- [ ] Documents follow the template structure.
- [ ] Parallel agents completed without errors.
- [ ] User informed of next steps.
</success_criteria>
