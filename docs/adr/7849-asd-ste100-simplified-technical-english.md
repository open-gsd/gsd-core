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
