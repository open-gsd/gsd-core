---
name: gsd-update
description: "Update GSD to the latest version and display the changelog."
argument-hint: "[--sync | --reapply | --next | --rc] [--from <runtime>] [--to <runtime|all>] [--dry-run | --apply] [--interactive=exceptions|all]"
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Glob
  - Grep
  - AskUserQuestion
---


<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Check for GSD updates, install an update if available, and display what changed.

This command routes to the update workflow, which handles:
- Version detection (local versus global installation)
- npm version checking
- Changelog fetching and display
- User confirmation with a clean-install warning
- Update execution and cache clearing
- A restart reminder
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/update.md
</execution_context>

<flags>
- **`--sync`**: Check the managed GSD skills of one runtime with the `sync-skills` workflow (`--from`, `--to`, `--dry-run` and `--apply`). `--to` must name the same runtime as `--from`. A sync between runtimes is refused (#3025), so use the installer for a different runtime.
- **`--reapply`**: Reapply local modifications after a GSD update. Uses a three-way comparison (pristine baseline, user-modified backup, and newly installed version) to merge user customizations back. Runs the `reapply-patches` workflow.
  - **`--interactive[=exceptions|all]`** (with `--reapply` only): Display each user edit next to the stock text with a recommended disposition. Wait for a keep, retire, or rewrite decision per edit. `all` shows every edit. `exceptions` (bare `--interactive`) shows only edits that upstream adopted, partly adopted, reworded around, or orphaned, and keeps the rest. Without this flag, `--reapply` behaves as before.
- **`--next`** (alias **`--rc`**): Target the `@next` release-candidate dist-tag instead of `@latest` to install or refresh a release candidate (for example, `1.4.0-rc.1`). Scope and runtime detection, changelog preview, custom-file backup, and cache clearing still apply. Omitting this flag continues to target `@latest`.
- **(no flag)**: Perform a standard update: check for a new version, show the changelog, and install.
</flags>

<process>
If the arguments contain `--interactive` (bare or with a value) without `--reapply`, stop and report: `--interactive applies only to --reapply (for example: /gsd-update --reapply --interactive=all)`. Do nothing else.

Parse the first token of the `<arguments>` block:
- If it is `--sync`, strip the flag and execute the `sync-skills` workflow, passing the remaining arguments for `--from`, `--to`, `--dry-run`, and `--apply`.
- If it is `--reapply`, strip the flag and execute the `reapply-patches` workflow, passing the remaining arguments (for example, `--interactive=all`) to it.
- Otherwise (including `--next` or `--rc`), execute the `update` workflow end-to-end, passing the `<arguments>` block through so the workflow's `parse_update_channel` step can select the release channel.

</process>

<execution_context_extended>
@~/.claude/gsd-core/workflows/sync-skills.md
@~/.claude/gsd-core/workflows/reapply-patches.md
</execution_context_extended>
