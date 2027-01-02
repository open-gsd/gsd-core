# ADR-7849: ASD-STE100 Simplified Technical English for GSD commands, skills, and English Markdown

- **Status:** Accepted
- **Date:** 2026-12-29
- **Issue:** [#7849](https://github.com/open-gsd/gsd-core/issues/7849)
- **PR:** [#7850](https://github.com/open-gsd/gsd-core/pull/7850)
- **Supersedes:** none.
- **Related:** [ADR-0002](0002-command-contract-validation-module.md) (command contract validation), [ADR-0011](0011-skill-surface-budget-module.md) (skill surface budget), [ADR-1593](1593-skill-mapping-converter-methodology.md) (skill mapping converters), [ADR-4780](4780-labeled-arguments-block.md) (standing `<arguments>` block), [ADR-4909](4909-shipped-surface-contract-seam.md) (shipped surface contracts)

## Context

GSD commands and skills guide autonomous AI agents across multiple model families and runtimes. Unconstrained English prose introduces ambiguity that degrades agent execution reliability.

Before this decision, command templates under `commands/gsd/` mixed contractions, Latin abbreviations, informal idioms, arrow shorthand, and multi-clause sentences over 25 words. Different models interpret informal phrasing inconsistently, which weakens instruction following and increases drift across generated runtime surfaces.

GSD already enforces structural and contract invariants on commands and skills through [ADR-0002](0002-command-contract-validation-module.md), [ADR-0011](0011-skill-surface-budget-module.md), [ADR-1593](1593-skill-mapping-converter-methodology.md), [ADR-4780](4780-labeled-arguments-block.md), and [ADR-4909](4909-shipped-surface-contract-seam.md). It lacked a controlled-language standard and automated CI gate for English prose.

## Decision

### 1. Normative standard

All English Markdown prose and all skill file updates follow ASD-STE100 Simplified Technical English:

- Organization: Aerospace, Security and Defence Industries Association of Europe (ASD) / Simplified Technical English Maintenance Group (STEMG).
- Title: *ASD-STE100 Simplified Technical English: Standard for Technical Documentation*.
- Edition: Issue 9, 15 January 2025, Brussels, Belgium.
- Reference: European Union Trade Mark No. 017966390; `https://www.asd-ste100.org/`.

### 2. Command and skill corpus

All 73 command definitions in `commands/gsd/` use ASD-STE100 Issue 9 prose. Generated skill mirrors in `skills/` and `pi/package-skills/` inherit the standard through `npm run gen:plugin-skills` and `npm run gen:pi-package-skills`.

Machine-parsed syntax stays untouched so runtime contracts remain intact:

- YAML frontmatter keys, routing descriptions, and round-trip fields.
- Fenced code blocks, inline code spans, and shell snippets.
- Standing `<arguments>` blocks ([ADR-4780](4780-labeled-arguments-block.md)), `@`-includes, and exact CLI tokens.

### 3. Contributor and AI agent policy

[CONTRIBUTING.md](../../CONTRIBUTING.md), [docs/contributor-standards.md](../contributor-standards.md), and [GEMINI.md](../../GEMINI.md) require ASD-STE100 Issue 9 compliance for all English Markdown contributions. They also require all AI coding agents to submit skill file updates in STE.

### 4. Automated CI enforcement

[scripts/lint-ste.cjs](../../scripts/lint-ste.cjs) (`npm run lint:ste`, wired into `npm run lint:ci:checks`) enforces deterministic STE rules in CI:

- `ste/no-contraction`: rejects contractions while allowing possessives and code spans.
- `ste/no-latin-abbrev`: rejects Latin abbreviations in prose outside code spans.
- `ste/no-prose-arrow`: rejects arrow shorthand in prose outside tables and code.
- `ste/unapproved-word`: flags unapproved verbs, idioms, and wordy phrases with approved replacements.
- `ste/sentence-length`: limits prose sentences to at most 25 words.
- `ste/untracked-ignore`: requires an explicit reason on any `<!-- ste-ignore: reason -->` suppression comment.

In default and CI modes, the lint checks all `commands/gsd/*.md` files in full. When `--base` or `GITHUB_BASE_REF` is set, it also checks added or modified lines of eligible English Markdown files in the PR diff.

Generated skill mirrors, `docs/adr/`, localized trees, generated inventory files, and `tests/` are excluded from the default scan. Unit and CLI tests for the lint live in [tests/lint-ste.test.cjs](../../tests/lint-ste.test.cjs).

## Consequences

- **Gained:** Command instructions and contributor docs use direct active voice, approved terminology, and short sentences under 25 words. Automated CI checks prevent new STE regressions on every PR.
- **Cost:** Contributors and AI agents must write concise sentences and avoid contractions or informal idioms in English Markdown.
- **Escape hatch:** A line that cannot follow a rule can use `<!-- ste-ignore: reason -->` with a non-empty justification.
- **Boundary:** [scripts/lint-ste.cjs](../../scripts/lint-ste.cjs) enforces deterministic lexical and structural checks rather than full 850-word semantic dictionary parsing. Semantic clarity remains subject to code review and behavioral tests.

## Alternatives considered

- **Unenforced style guidance:** Documenting STE without a CI lint allows prose drift within weeks.
- **LLM-based CI lint:** Non-deterministic grading adds latency, cost, and flaky CI failures.
- **Single-PR rewrite of all historical Markdown:** Rewriting every legacy document at once creates unnecessary merge conflicts. Diff-scoped enforcement on PR changes protects new prose immediately.

## Verification

Run the STE lint, unit tests, and ADR index check:

```bash
npm run lint:ste
node --test tests/lint-ste.test.cjs
node scripts/gen-adr-index.cjs --check
```

## Amendment (2026-12-29): the lint follows section 8 of Issue 9 (#7903)

This amendment replaces the rule list in section 4 and the statement about the approved word count.

### Block reading

The lint reads blocks, not lines. A block is a paragraph, a list item or a heading. A sentence that continues on the next line is one sentence. A blank line, a new list item, a heading, a table row, a fence, a tag line, an `@` include line, a thematic break and a hard line break end a block. In diff mode, a finding counts when one source line of its sentence changed.

### Code and excluded paths

The lint does not read code as prose. Code is a fenced block, and a line that is indented 4 columns or more beyond the content column of its container while no paragraph is open. The column is 0 outside a list. A footnote definition is a container with content column 4. A fence in a list item also ends at the first line that is not blank and is indented less than the content column of that item. A fence in a blockquote also ends where the blockquote ends. `pi/package-agents/` is excluded, as the other generated mirrors are.

### Word count

The count follows section 8 of Issue 9:

- A vertical list: the introduction and each item are separate sentences (rule 8.4).
- Text in parentheses is one word in its sentence. Its content is a separate sentence (rule 8.5). A group that is attached to a word, as in `test(s)`, adds no word.
- A number, a number with a unit, an abbreviation, an identifier, quoted text and a code span are one word each (rule 8.6).
- A hyphenated group is one word (rule 8.7).

Titles, proper names and formulas count word by word, because a script cannot recognize them.

### Rules

| Rule | Severity | Basis |
|---|---|---|
| `ste/no-semicolon` | error | Rule 8.1 |
| `ste/sentence-length` (25 words) | error | Rule 6.3 |
| `ste/sentence-length-procedural` (20 words) | warning | Rule 5.1 |
| `ste/no-contraction` | error | Rule 4.2 |
| `ste/unapproved-word` | error | Rules 1.1 and 1.10 |
| `ste/no-latin-abbrev` | error | Project rule. GR-6 is a recommendation, not a rule. |
| `ste/no-prose-arrow` | error | Project rule. Issue 9 has no rule for arrows. |
| `ste/untracked-ignore` | error | Project rule |

The 20-word limit is a warning, because the script guesses the text type: it looks only at list items that start with a command verb. Quoted text has no contraction or semicolon findings. A warning does not change the exit code, and `--json` gives the severity of each finding.

### Exit codes

Exit 0 means no error. Exit 1 means one error or more. Exit 2 means a usage error, or a base ref that cannot be read, or a `git diff` that fails. In the default mode, no command file in `commands/gsd` also gives exit 2. With `--all`, no Markdown file to check, or a folder that the script cannot read, also gives exit 2.

### Scope of `ste-ignore`

A comment with a reason at the end of a line covers each sentence that has text on that line, in full. A comment with a reason on its own line covers the next block.

### Dictionary

Issue 9 states 875 approved words, not 850. The project does not commit or ship STE dictionary data, or a word list that comes from it, without written permission from ASD.
