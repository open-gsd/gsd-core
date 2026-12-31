---
name: gsd:inbox
description: Triage and review open GitHub issues and PRs against project templates and guidelines.
argument-hint: "[--issues] [--prs] [--label] [--close-incomplete] [--repo owner/repo]"
allowed-tools:
  - Read
  - Bash
  - Write
  - Grep
  - Glob
  - AskUserQuestion
requires: [review]
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Perform one-command triage of the project's GitHub inbox. Fetch all open issues and pull requests, then review each item against its template requirements (feature, enhancement, bug, chore, or PR). Report completeness and compliance, and optionally apply labels or close non-compliant submissions.

**Workflow steps:**
1. Detect the repository.
2. Fetch open issues and pull requests.
3. Classify each item by type.
4. Review each item against its template.
5. Report the findings.
6. Optionally apply labels, post comments, or close non-compliant items.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/inbox.md
</execution_context>

<context>
**Flags:**
- `--issues`: Review only issues and skip pull requests.
- `--prs`: Review only pull requests and skip issues.
- `--label`: Automatically apply recommended labels after review.
- `--close-incomplete`: Close issues and pull requests that fail template compliance, posting a comment that explains why.
- `--repo owner/repo`: Override the auto-detected repository (defaults to the current git remote).
</context>

<process>
Execute the workflow end-to-end.
Parse flags from the `<arguments>` block and pass them to the workflow.
</process>
