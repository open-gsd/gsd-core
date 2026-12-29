---
name: gsd-ingest-docs
description: "Bootstrap or merge a .planning/ setup from existing ADRs, PRDs, SPECs, and docs."
---
Invoke this Pi skill with `/skill:gsd-ingest-docs`.

**Pi dispatch (fail closed).** Pi has no built-in subagent API; GSD provides the `gsd_dispatch` tool. Where a workflow step dispatches a named `gsd-*` role, call `gsd_dispatch` with `role` (the installed role name) and `task` (the full task text). A workflow that still writes the step as an `Agent(...)` call means the same: its `subagent_type` is the `role` and its `prompt` is the `task`. The role runs in an isolated child session and cannot dispatch further, so a step that needs nested dispatch cannot run on Pi. If `gsd_dispatch` reports the role unresolved or the child failed, STOP that step and surface the error. If the workflow marks the step optional, say so and offer to skip it and continue; if it is required, stop the run. Never execute the role's work inline as a substitute.

**Pi includes.** Pi does not expand `@path` references in a skill. Before doing anything else, read every file listed under `<execution_context>` below with your read tool (the leading `@` is accepted), then follow the workflow they define.



<arguments>(the text typed after the skill name)</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Build a complete `.planning/` setup (or merge into an existing one) from multiple pre-existing planning documents (ADRs, PRDs, SPECs, and DOCs) in a single pass.

- **Net-new bootstrap** (`--mode new`, default when `.planning/` is absent): Synthesize document content into `PROJECT.md`, `REQUIREMENTS.md`, `ROADMAP.md`, and `STATE.md`, delegating final generation to `gsd-roadmapper`.
- **Merge into existing** (`--mode merge`, default when `.planning/` is present): Append phases and requirements derived from the ingested documents, hard-blocking any contradiction with existing locked decisions.

Most conflicts are synthesized automatically using the precedence rule `ADR > SPEC > PRD > DOC` (overridable via a manifest). Unresolved cases are surfaced in `.planning/INGEST-CONFLICTS.md` under three categories: auto-resolved, competing variants, and unresolved blockers. The `BLOCKER` gate from the shared conflict engine prevents any destination file from being written while unresolved contradictions exist.

- **Inputs:** Directory-convention discovery (`docs/adr/`, `docs/prd/`, `docs/specs/`, `docs/rfc/`, and root-level `{ADR,PRD,SPEC,RFC}-*.md` files), or an explicit `--manifest <file>` YAML file listing `{path, type, precedence?}` per document.
- **v1 constraints:** There is a hard cap of 50 documents per invocation, and `--resolve interactive` is reserved for a future release.
</objective>

<execution_context>
@__GSD_PI_ENGINE_ROOT__/gsd-core/workflows/ingest-docs.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/ui-brand.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/gate-prompts.md
@__GSD_PI_ENGINE_ROOT__/gsd-core/references/doc-conflict-engine.md
</execution_context>

<context>
Arguments: see the `<arguments>` block above.
</context>

<process>
Execute the `ingest-docs` workflow end-to-end. Preserve all approval gates (discovery, conflict report, and routing) as well as the `BLOCKER` safety rule.
</process>
