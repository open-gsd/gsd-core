# Contributing to GSD Core

## Getting Started

```bash
# Clone the repo
git clone https://github.com/open-gsd/gsd-core.git
cd gsd-core

# Activate the pinned Node version from .nvmrc
nvm use

# Validate your environment
npm run check:env

# Install dependencies (reproducible, lockfile-driven)
npm ci

# Run tests
npm test
```

`npm ci` is required over `npm install`. It installs exactly what `package-lock.json`
specifies and fails fast if the lockfile is out of sync — this is intentional.

**[docs/contributing/bootstrap.md](docs/contributing/bootstrap.md)** is the source of truth
for setup. See it for Node version managers other than nvm (fnm, asdf, mise), the
environment validator, daily commands, and troubleshooting.

---

## Types of Contributions

GSD accepts three types of contributions. Each type has a different process and a different bar for acceptance. **Read this section before opening anything.**

### 🐛 Fix (Bug Report)

A fix corrects something that is broken, crashes, produces wrong output, or behaves contrary to documented behavior.

**Process:**
1. Open a [Bug Report issue](https://github.com/open-gsd/gsd-core/issues/new?template=bug_report.yml) — fill it out completely.
2. Wait for a maintainer to confirm it is a bug (label: `confirmed-bug`). For obvious, reproducible bugs this is typically fast.
3. Fix it. Write a test that would have caught the bug.
4. Open a PR using the [Fix PR template](.github/PULL_REQUEST_TEMPLATE/fix.md) — link the confirmed issue.

**Rejection reasons:** Not reproducible, works-as-designed, duplicate of an existing issue.

---

### ⚡ Enhancement

An enhancement improves an existing feature — better output, faster execution, cleaner UX, expanded edge-case handling. It does **not** add new commands, new workflows, or new concepts.

**The bar:** Enhancements must have a scoped written proposal approved by a maintainer before any code is written. A PR for an enhancement will be closed without review if the linked issue does not carry the `approved-enhancement` label.

**Process:**
1. Open an [Enhancement issue](https://github.com/open-gsd/gsd-core/issues/new?template=enhancement.yml) with the full proposal.  The issue template requires: the problem being solved, the concrete benefit, the scope of changes, and alternatives considered.
2. **Wait for maintainer approval.** A maintainer must label the issue `approved-enhancement` before you write a single line of code. Do not open a PR against an unapproved enhancement issue — it will be closed.
3. Write the code. Keep the scope exactly as approved. If scope creep occurs, comment on the issue and get re-approval before continuing.
4. Open a PR using the [Enhancement PR template](.github/PULL_REQUEST_TEMPLATE/enhancement.md) — link the approved issue.

**Rejection reasons:** Issue not labeled `approved-enhancement`, scope exceeds what was approved, no written proposal, duplicate of existing behavior.

---

### ✨ Feature

A feature adds something new — a new command, a new workflow, a new concept, a new integration. Features have the highest bar because they add permanent maintenance burden to a solo-developer tool maintained by a small team.

**The bar:** Features require a complete written specification approved by a maintainer before any code is written. A PR for a feature will be closed without review if the linked issue does not carry the `approved-feature` label. Incomplete specs are closed, not revised by maintainers.

**Process:**
1. **Discuss first** — check [Discussions](https://github.com/open-gsd/gsd-core/discussions) to see if the idea has been raised. If it has and was declined, don't open a new issue.
2. Open a [Feature Request issue](https://github.com/open-gsd/gsd-core/issues/new?template=feature_request.yml) with the complete spec. The template requires: the solo-developer problem being solved, what is being added, full scope of affected files and systems, user stories, acceptance criteria, and assessment of maintenance burden.
3. **Wait for maintainer approval.** A maintainer must label the issue `approved-feature` before you write a single line of code. Approval is not guaranteed — GSD is intentionally lean and many valid ideas are declined because they conflict with the project's design philosophy.
4. Write the code. Implement exactly the approved spec. Changes to scope require re-approval.
5. Open a PR using the [Feature PR template](.github/PULL_REQUEST_TEMPLATE/feature.md) — link the approved issue.

**Rejection reasons:** Issue not labeled `approved-feature`, spec is incomplete, scope exceeds what was approved, feature conflicts with GSD's solo-developer focus, maintenance burden too high.

---

### 📐 Proposing an ADR or PRD

An ADR (Architecture Decision Record) documents a significant architectural decision. A PRD (Product Requirements Document) captures the what and why of a feature before implementation. Both are governed by the same issue-first rule as everything else.

**Process:**

1. Open an issue of the appropriate type (enhancement for an ADR revisiting an existing area, feature for a new architectural surface, chore for policy/docs decisions). Fill it out completely.
2. **Wait for maintainer approval.** A maintainer must label the issue `approved-enhancement`, `approved-feature`, or confirm the chore before any file is created.
3. The GitHub-assigned issue number becomes your filename prefix. Create the file on a branch named after the issue:
   - `docs/adr/<issue#>-<slug>.md` for ADRs
   - `docs/prd/<issue#>-<slug>.md` for PRDs
   - Branch: `docs/<issue#>-<slug>`
4. Open a PR using the appropriate template and close the issue with `Closes #<issue#>` in the PR body.

**One issue = one ADR-or-PRD = one PR.** Do not batch multiple decisions into one file or one PR.

**Do not compute a "next number" locally.** Any PR that uses the legacy `NNNN-*` sequential pattern for a *new* ADR or PRD will be asked to rename the file to the `<issue#>-<slug>.md` format before merge.

**Example:** Issue #2264 was opened, approved, and its number became the prefix: `docs/adr/2264-golden-parity-redesign.md`.

**Rejection reasons:** Issue not approved before file was created, filename uses local-compute sequential number instead of issue#, multiple decisions bundled in one PR, file placed in wrong directory (`docs/adr/` vs `docs/prd/`).

**This process is for a *new* ADR file.** An accepted ADR is never rewritten from scratch — check `docs/adr/` first for a broader ADR that already owns the area. Amending one is a separate, lighter-weight path: see **[`docs/contributor-standards.md` — "Amending an accepted ADR"](docs/contributor-standards.md#amending-an-accepted-adr)** for the two established patterns (an in-place dated section, or a new ADR that declares `Amends`/gets the reciprocal `Amended by` back-link).

---

## The Issue-First Rule — No Exceptions

> **No code before approval.**

For **fixes**: open the issue, confirm it's a bug, then fix it.
For **enhancements**: open the issue, get `approved-enhancement`, then code.
For **features**: open the issue, get `approved-feature`, then code.

PRs that arrive without a properly-labeled linked issue are closed automatically. This is not a bureaucratic hurdle — it protects you from spending time on work that will be rejected, and it protects maintainers from reviewing code for changes that were never agreed to.

---

## Where Do I Open My PR? (Branching Model)

GSD uses two long-lived branches: `main` (production, what's on npm `@latest`)
and `next` (integration for the upcoming release). **Almost every PR targets
`next`.** Full guide: [`docs/branching.md`](docs/branching.md).

| Your branch | PR target | Notes |
|---|---|---|
| `feat/NNN-slug` | `next` | Default for all new features |
| `fix/NNN-slug` | `next` | Default for all bug fixes; ships in next minor or via hotfix cherry-pick |
| `chore/`, `docs/`, `refactor/`, `test/`, `perf/`, `ci/`, `revert/` | `next` | All routine work |
| `fix/critical-NNN-slug` | `main` | Production-down emergencies only; auto-back-merges to `next` |
| `release/X.Y.0` | `main` | Created by `release.yml` — don't make these by hand |
| `hotfix/X.Y.Z` | `main` | Created by `release.yml` (dispatch with a patch version X.Y.Z) — don't make these by hand |
| Stabilization PR for an in-flight release | `release/X.Y.0` | Fix a regression found during the RC cycle |

**Day-to-day commands:**

```bash
git fetch origin
git checkout next
git pull --ff-only origin next
git checkout -b fix/3187-config-corruption
# ... commit, push
gh pr create --base next --repo open-gsd/gsd-core
```

If you target the wrong branch by accident, the `PR Target Validator`
workflow will post a comment with the one-line fix (click "Edit" by the PR
title and change the base branch — no need to recreate the PR).

**Why this matters:** Under the old single-branch model, every PR rebased onto
`main`, which moved on every merge. `next` moves far less often — only when
another PR to `next` lands — so in practice you rebase much less.

**But `next` does still require "up-to-date before merging".** Branch
protection has `required_status_checks.strict = true`; check it yourself with
`gh api repos/open-gsd/gsd-core/branches/next/protection --jq '.required_status_checks.strict'`.
If another PR lands while yours is open, yours goes `BEHIND` and must be
rebased before it can merge.

Budget for that, because the rebase is not free here: **it changes your HEAD
sha, which invalidates the sha-bound pass marker the push gate reads**, so a
rebase means re-running the full remote verification and another CI cycle
before the gate clears again. Rebase *last* — immediately before you push for
review — rather than paying for a verification you are about to discard.

---

## Pull Request Guidelines

### Architecture & Domain Standards (Maintainer-Defined)

The following files are maintainer-owned coding standards and must be treated as canonical when contributing:

- `CONTEXT.md` — domain language and module naming standards
- `docs/adr/` — Architecture Decision Records (ADRs) for accepted architectural decisions

Full contributor requirements — including CONTEXT.md format, ADR governance, and AI-agent-assisted work standards — are in **[`docs/contributor-standards.md`](docs/contributor-standards.md)**.

Contributor requirements (summary):
- Read `CONTEXT.md` before naming or refactoring modules/interfaces/seams.
- Use `CONTEXT.md` vocabulary consistently in code comments, tests, issue/PR text, and docs for the touched area.
- Check relevant ADRs in `docs/adr/` before proposing or implementing architectural changes.
- If a change intentionally revisits an ADR decision, call it out explicitly in the linked issue and PR rationale.
- Do not rewrite maintainer intent in `CONTEXT.md`/ADRs as part of drive-by cleanup; propose focused updates tied to approved scope.
- If using an AI assistant, prompt it to read `CONTEXT.md` and the relevant ADRs before writing any code or docs, and verify it used the correct vocabulary before opening the PR.

**Every PR must link to an approved issue.** PRs without a linked issue are closed without review, no exceptions.

- **No draft PRs** — draft PRs are automatically closed. Only open a PR when it is complete, tested, and ready for review. If your work is not finished, keep it on your local branch until it is.
- **Use the correct PR template** — there are separate templates for [Fix](.github/PULL_REQUEST_TEMPLATE/fix.md), [Enhancement](.github/PULL_REQUEST_TEMPLATE/enhancement.md), and [Feature](.github/PULL_REQUEST_TEMPLATE/feature.md). Using the wrong template or using the default template for a feature is a rejection reason.
- **Link with a closing keyword** — use `Closes #123`, `Fixes #123`, or `Resolves #123` in the PR body. The CI check will fail and the PR will be auto-closed if no valid issue reference is found.
  - **Test-only and docs-only follow-up PRs may reference without closing.** If your PR is documentation or regression coverage only — say, a repo-wide guard for a fix that already shipped — and there is no open issue for it to close, use a non-closing reference instead: `Refs #123`. `Ref`, `Refs`, `References`, `Relates to`, `Related to`, and `Follow-up to` are all accepted in that position. Do **not** write a closing keyword against an already-closed issue to satisfy the check; on merge it closes nothing, and it trains readers to treat closing keywords as decorative.
  - **Qualifying diff shape:** every changed file must be under `tests/`, under `docs/`, under `.out-of-scope/` (knowledge-base entries recording declined requests), or a root-level `*.md` (`README.md`, `CONTRIBUTING.md`, …). This mirrors the doc-only classification the push gate already uses, and it is deliberately root-only — markdown under a subdirectory (`gsd-core/workflows/*.md`, `agents/*.md`, `commands/**/*.md`) is runtime-loaded text, not documentation, so it still requires a closing keyword. `CHANGELOG.md` is excluded too: edit it through a `.changeset/` fragment, never directly.
  - This weaker form is accepted **only** for that diff shape. A PR touching anything else still needs a closing keyword, and a PR with no issue reference at all still fails. On a very large PR (more than 100 changed files) the check cannot confirm the diff shape and falls back to requiring a closing keyword.
- **One concern per PR** — bug fixes, enhancements, and features must be separate PRs
- **No drive-by formatting** — don't reformat code unrelated to your change
- **Don't bundle test-fixture updates into `docs:` or unrelated commits** — when a production change makes an existing test assertion stale, the test correction MUST land as its own `test:` (or `fix:`) commit, not bundled into a `docs:` commit that also updates the explanation. The release-sdk hotfix cherry-pick filter routes by commit-subject prefix (`fix:`, `chore:`, `test:`); a test-fixture correction packed under a `docs:` prefix is invisible to the picker and ships a half-state to the hotfix branch — production code changed, test assertion stale. v1.42.3 hit this exact mode (#3621). The fix is upstream: keep the test-fixture commit separate.
- **CI must pass** — all configured matrix jobs must be green. Node 24 is the compatibility floor and primary target; Node 26 compatibility must be preserved for code and tests even when a Node 26 CI lane is not yet available.
- **Scope matches the approved issue** — if your PR does more than what the issue describes, the extra changes will be asked to be removed or moved to a new issue

## CHANGELOG Entries — Drop a Fragment

**Do not edit `CHANGELOG.md` directly.** Two PRs that both append to a `### Fixed` block always conflict on merge — git can't pick a serialization order without a human. Instead, every PR with user-facing changes drops a fragment file in `.changeset/`.

```bash
npm run changeset -- --type Fixed --pr <YOUR_PR_NUMBER> \
  --body "**\`/gsd-foo\` no longer drops trailing slashes** — explain the user-visible change."
```

This writes `.changeset/<adjective>-<noun>-<noun>.md`. Three random words → concurrent PRs never collide. Allowed `type:` values follow [Keep a Changelog](https://keepachangelog.com/): `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`.

Fragments are consolidated into `CHANGELOG.md` at release time by the release workflow. See [`.changeset/README.md`](.changeset/README.md) for the format spec and [#2975](https://github.com/open-gsd/gsd-core/issues/2975) for the rationale.

**CI enforcement:** the `Changeset Required` workflow (`scripts/changeset/lint.cjs`) fails any PR that touches `bin/`, `gsd-core/`, `src/`, `agents/`, `commands/`, `hooks/`, or `sdk/src/` without a `.changeset/*.md` fragment. (`src/` is the TypeScript source of truth compiled into `gsd-core/bin/lib/*.cjs`, so editing it is a user-facing change even though the generated `.cjs` is gitignored and never appears in the diff.)

> **Running it locally.** The lint derives its changed-file set from `GITHUB_BASE_REF`, which only CI sets. `node scripts/changeset/lint.cjs` on a developer machine therefore does **not** evaluate your branch and can report success on a PR that CI will fail. Pass the base explicitly to reproduce the CI result:
>
> ```bash
> GITHUB_BASE_REF=next node scripts/changeset/lint.cjs
> ``` The gate also **validates the content** of every changed fragment: a fragment whose frontmatter does not parse (e.g. a `pr: 0` placeholder that was never backfilled to the real PR number) fails the gate with `fail_invalid_fragment`, naming the offending file. This stops a malformed fragment from merging to `next` and only detonating later in the release job's CHANGELOG render.

**Opt-out:** PRs with no user-facing impact (test refactors, lint config changes, CI tweaks, formatting-only changes) can add the `no-changelog` label. The lint honors it. When unsure whether a change is user-facing, **add the fragment**.

### Release notes formatting

GitHub release notes are generated automatically. The release and hotfix
workflows first create the release with `gh release create --generate-notes`,
then run `scripts/release-notes/format-github-release-notes.cjs --apply` to
rewrite the body into the project's curated format: an **Install** block,
followed by **What's Changed** grouped into **Feature** / **Enhancement** /
**Fix** sections (classified by each PR's conventional-commit title prefix —
`feat` → Feature, `fix` → Fix, non-user-facing types `test`/`chore`/`ci`/`docs`/`refactor`/`perf`/`revert` → omitted from the user-facing notes, everything else → Enhancement), then
**New Contributors** and the **Full Changelog** link.

To re-format an existing release by hand (e.g. backfilling an older release):

```bash
node scripts/release-notes/format-github-release-notes.cjs \
  --tag vX.Y.Z --repo open-gsd/gsd-core --apply
```

Omit `--apply` to print the reformatted body to stdout for review without
publishing.

### PR title convention (enforced at open time)

Because the changelog is built from PR titles, your **PR title** must follow:

```
type(#<issue>): short summary
```

- **Start with the type** — `feat`, `fix`, or any other conventional type
  (`chore`, `docs`, `refactor`, …). No leading tags or prefixes: a title like
  `[security] fix(config): …` defeats the `^fix` bucket anchor and silently
  files the entry under the wrong changelog section.
- **Put the linked issue ref in the scope** — `(#<digits>)`. This is what
  renders as a link to the issue in the changelog line. `fix(core): …` buckets
  correctly but produces a changelog entry with **no issue link**.
- A breaking-change marker is fine: `feat(#42)!: …`.

Examples: `fix(#1542): roadmap rollback`, `feat(#39): milestone-prefixed phase IDs`,
`enhance(#1549): add PR-title validator`.

**CI enforcement:** `pr-title-validator.yml` checks the title on open/edit and
fails with the required format if it doesn't conform. It reuses the same matcher
the changelog classifier uses (`scripts/release-notes/conventional-title.cjs`), so a title
that passes the check is guaranteed to bucket and link correctly. Fix a flagged
title by editing it in place — the check re-runs on edit, no need to recreate
the PR.

## Documentation Updates — Update the Relevant Docs

If your PR adds, changes, deprecates, or removes user-visible behavior, you **must** update the relevant documentation in `docs/`. CI will fail any PR whose changeset fragment is typed `Added`, `Changed`, `Deprecated`, or `Removed` without also modifying at least one file under `docs/` ([#3213](https://github.com/open-gsd/gsd-core/issues/3213)).

`Fixed` and `Security` fragments do not trigger this lint — bug fixes restore documented behavior, they do not introduce new behavior to document. (Edit the docs anyway if a fix corrects something the docs got wrong.)

### Which docs to update

| Change type | Required doc updates |
|---|---|
| New command or flag | `docs/COMMANDS.md`, `docs/FEATURES.md` |
| Changed command behavior or output | `docs/USER-GUIDE.md`, `docs/COMMANDS.md` |
| Configuration / schema change | `docs/CONFIGURATION.md` |
| Architectural change | `docs/ARCHITECTURE.md`, `docs/adr/` |
| Agent or skill change | `docs/reference/agents.md` |
| Removed command, flag, or workflow | All docs that referenced it |

### Language policy

All English Markdown files in this repository must adhere to Simplified Technical English (STE). This includes documentation under `docs/`, root Markdown guides, workflows, agents, and skill or command definitions.

**Normative standard:**

- **Author:** Aerospace, Security and Defence Industries Association of Europe (ASD) / Simplified Technical English Maintenance Group (STEMG)
- **Title:** *ASD-STE100 Simplified Technical English: Standard for Technical Documentation*
- **Edition:** Issue 9, 15 January 2025, Brussels, Belgium
- **Registration:** European Union Trade Mark No. 017966390 (https://www.asd-ste100.org/)

Apply these ASD-STE100 rules to all English Markdown prose:

- Use formal spellings and avoid contractions.
- Avoid Latin abbreviations such as `e.g.`, `i.e.`, `etc.`, and `vs.` in prose.
- Replace prose arrow shorthand with explicit words.
- Use approved STE vocabulary without slang, idioms, or colloquial phrases.
- Limit a sentence to 25 words (ASD-STE100 Rule 6.3). The maximum for a procedural step is 20 words (Rule 5.1). The lint reports this limit as a warning.
- Do not use semicolons (Rule 8.1).
- Count words as section 8 does: a code span, a quote, a number with its unit or a parenthesis group is one word ([ADR-7849](docs/adr/7849-asd-ste100-simplified-technical-english.md)).
- Use `<!-- ste-ignore: <reason> -->` only when a pinned contract requires an exact literal string. At the end of a line, it covers each sentence with text on that line. On its own line, it covers the next block.

CI validates STE compliance on every run through `scripts/lint-ste.cjs` (`npm run lint:ste`, included in `npm run lint:ci:checks`).

**AI agent skill requirement:** All AI agents must submit skill file updates in ASD-STE100 Simplified Technical English. Edit the canonical sources under `commands/gsd/*.md` and regenerate derived skills (`npm run gen:plugin-skills` and `npm run gen:pi-package-skills`). Verify all changes with `npm run lint:ste` before opening a pull request.

The translated READMEs (`README.pt-BR.md`, `README.zh-CN.md`, `README.ja-JP.md`, `README.ko-KR.md`) are community-maintained translations and do not need to be updated by every PR.

### CI enforcement

The `Docs Required` workflow (`scripts/lint-docs-required.cjs`) reads the changeset fragments touched in the PR diff. If any has type `Added` / `Changed` / `Deprecated` / `Removed`, it requires at least one file under `docs/` to also appear in the diff.

### Opt-outs (with paper trail)

When a change genuinely has no user-facing documentation impact (infrastructure rewrite, internal refactor, test-only addition, CI fix), use one of:

- **Label:** add the `no-docs` label to the PR. Leave a comment explaining why no docs update was needed.
- **Per-fragment marker:** add `<!-- docs-exempt: <reason> -->` **on its own line** inside the body of each triggering changeset fragment (typically at the end). The reason is **required and must be non-empty** — a bare `<!-- docs-exempt -->` or `<!-- docs-exempt: -->` is rejected (no audit trail = no exemption). The marker is extracted at parse time by `scripts/changeset/parse.cjs` and stripped from the body before the CHANGELOG.md and GitHub release-notes serializers see it — it leaves a paper trail in the source fragment without leaking into published release notes. Inline mentions of the marker syntax (e.g. inside backticks) are intentionally ignored; the parser only acts on a marker that occupies its own line. Both routes leave a paper trail; the label is global, the marker is per-fragment for mixed PRs.

When unsure whether a change is user-facing, **update the docs**.

### The published site

The GSD Core pages on docs.opengsd.net, all but `introduction` and `quickstart`, are exported from `docs/` in this repository, from the latest release. Edit `docs/` here, not those pages in `open-gsd/docs`. A new page needs no registration. A page meant only for contributors goes on the exclude list in `scripts/export-docs-site.config.json`. When you rename a page, add a redirect for its old address there too. `npm run lint:ci` fails on the violations the export lists, such as a dead link, an unsafe address or a page that would not parse on the site. See [How to export the docs to the published site](docs/how-to/export-the-docs-site.md).

### Adding a feature to `docs/FEATURES.md`

**`docs/FEATURES.md` is generated. Do not edit it by hand.** Add one fragment
under `docs/features/` and regenerate:

```
docs/features/<kebab-slug>.md
```

```markdown
---
id: 3840
title: Runtime Identity
group: v1.7.0 Features
---

**Purpose:** …
```

Then run `npm run regen:derived` (or just `npm run gen:features -- --write`) and
commit both the fragment and the regenerated `docs/FEATURES.md`.
`npm run lint:generated-sync` runs the `--check` twin, so a stale index cannot
merge. `--write` is fail-closed: it refuses to emit `docs/FEATURES.md` while any
fragment violation stands, so a `--write && git commit` chain cannot commit a
corrupt file. Pass `--force` only to see what a broken corpus would render as.

**Why fragments.** The old practice hand-allocated a monotonically increasing
integer at authoring time, and every feature PR wrote into *two* shared mutable
cells: the `### N.` heading and the hand-maintained table of contents. With
several PRs in flight everyone picked the same next integer, and two PRs adding
*differently numbered* features still collided on the TOC. #3831 was renumbered
165 → 166 → 167 → 168 across successive rebases — the last collision landing
*during* a verification run — and because every rebase invalidates the sha-keyed
pass marker, each collision also cost a full remote matrix run. This is the same
fix `.changeset/` already applies to `CHANGELOG.md`: one file per
contribution, consolidated by a generator. You add a new file and touch no
shared file, so there is nothing to collide on.

**The rules:**

1. **Any unique `id` is legal.** It does not have to be contiguous or maximal —
   58, 113 and 131 are already absent, and `6.5`, `27a` and `27b` are live
   non-integer ids. **Use your issue number** and you never have to revisit the
   choice after a rebase. `--check` rejects a duplicate with an `id_duplicate`
   violation naming both fragments, so a collision is a loud one-line fix in
   your own file, not a merge conflict.
2. **Never renumber a merged feature.** `id` is frozen once it ships: other docs
   link to `FEATURES.md#<id>-<slug>`, and `--check` now verifies every one of
   those inbound anchors resolves (`inbound_anchor_unresolved`). Renaming the
   *title* moves the anchor too — fix the inbound links in the same commit.
3. **Groups are derived, not registered.** `group` is the `##` heading text.
   Groups are ordered by their lowest-ordered member, so adding a release bucket
   is just the first fragment that names it. Optional per-group prose lives in
   `docs/features/_groups/<slug>.md`, which a feature PR never touches.
4. **`order` is optional.** It defaults to the numeric part of `id`, which is
   right for almost everything. Declare it only to place a section somewhere its
   number would not put it (`27b` precedes `27a` for historical reasons). When
   declared it must be an optionally-signed integer or decimal — `27`, `0`,
   `-1`, `+3`, `27.2`. Anything else is an `order_invalid` violation, including
   an empty value, a hex/binary/octal literal and exponential notation: all of
   those coerce to a finite number under JavaScript's `Number()`, so before
   #3840 a bare `order:` sorted the section to position 0 — ahead of every real
   feature — with no violation and a clean `--check`.
5. **Bodies start at `####`.** A `##` or `###` inside a fragment body would
   forge a group or a sibling section with no id and no TOC entry; `--check`
   rejects it (`body_heading_too_shallow`).

**Fork contributors:** there is nothing to coordinate and nothing to chase. Pick
your issue number, add your file, regenerate. If `docs/FEATURES.md` conflicts on
a rebase, discard your side and re-run `--write` — it is a derived artifact.

**Agents:** no Fleet allocation lease is needed for a feature number any more.
The lease that used to serialize `docs/FEATURES.md::section-number-allocation`
protected an invariant that no longer exists.

## Testing Standards

All tests use Node.js built-in test runner (`node:test`) and assertion library (`node:assert`). **Do not use Jest, Mocha, Chai, or any external test framework.**

> **Suite grouping.** Tests live in named suites (`unit`, `integration`, `install`, `security`, `slow`) selected by **filename suffix**: a file named `foo.security.test.cjs` belongs to the `security` suite; a file with no suffix (`foo.test.cjs`) belongs to `unit`. See [docs/TESTING-SUITES.md](docs/TESTING-SUITES.md) for the full policy, CI matrix, and per-suite scripts (`npm run test:unit`, `npm run test:security`, `npm run test:coverage:unit`, …). Default `npm test` still runs every test — backwards compatible.

### Required Imports

```javascript
const { describe, it, test, beforeEach, afterEach, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
```

### Setup and Cleanup

There are two approved cleanup patterns. Choose the one that fits the situation.

**Pattern 1 — Shared fixtures (`beforeEach`/`afterEach`):** Use when all tests in a `describe` block share identical setup and teardown. This is the most common case. A fixture built once in `before()` or at module scope is instead cleaned in `after()`.

```javascript
// GOOD — shared setup/teardown with hooks
describe('my feature', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('does the thing', () => {
    assert.strictEqual(result, expected);
  });
});
```

**Pattern 2 — Per-test cleanup (`t.after()`):** Use when individual tests require unique teardown that differs from other tests in the same block.

```javascript
// GOOD — per-test cleanup when each test needs different teardown
test('does the thing with a custom setup', (t) => {
  const tmpDir = createTempProject('custom-prefix');
  t.after(() => cleanup(tmpDir));

  assert.strictEqual(result, expected);
});
```

**Never use `try/finally` inside test bodies.** It is verbose, masks test failures, and is not an approved pattern in this project.

```javascript
// BAD — try/finally inside a test body
test('does the thing', () => {
  const tmpDir = createTempProject();
  try {
    assert.strictEqual(result, expected);
  } finally {
    cleanup(tmpDir); // masks failures — don't do this
  }
});
```

> `try/finally` is only permitted inside standalone utility or helper functions that have no access to test context.

### Use Centralized Test Helpers

Import helpers from `tests/helpers.cjs` instead of inlining temp directory creation:

```javascript
const { createTempProject, createTempGitProject, createTempDir, cleanup, runGsdTools } = require('./helpers.cjs');
```

| Helper | Creates | Use When |
|--------|---------|----------|
| `createTempProject(prefix?)` | tmpDir with `.planning/phases/` | Testing GSD tools that need planning structure |
| `createTempGitProject(prefix?)` | Same + git init + initial commit | Testing git-dependent features |
| `createTempDir(prefix?)` | Bare temp directory | Testing features that don't need `.planning/` |
| `cleanup(tmpDir)` | Removes directory recursively | A per-test directory: in `afterEach` or `t.after()`. A fixture built in `before()` or at module scope: in `after()` |
| `runGsdTools(args, cwd, env?)` | Runs a gsd-tools command in the test process (no child process) | Testing CLI commands |
| `await runGsdToolsAsync(args, cwd, env?)` | The same, for any command including the asynchronous ones | Testing `capability`, `review-lane`, `websearch` and the other commands `runGsdTools` refuses |
| `runGsdToolsProcess(args, cwd, env?)` | Runs the same command in a spawned `node gsd-tools.cjs` | Testing the process boundary itself, from a `*.process.test.cjs` file |

`runGsdTools` calls the CLI's own `main` through `runCliSync` (ADR-6315 item 15) and returns the
same `{ success, output, error, exitCode }` a spawned call returns. `tests/cli-parity.process.test.cjs`
proves command by command that both give the same exit code, stdout and stderr. What follows from that:

- The command runs in your test's process, so `mock.method` on a module the command uses takes effect. To
  inject a failure, mock the function; do not preload a patch into a child.
- Neither in-process helper ever spawns. Each refuses what it cannot do and names the helper that can:
  - a command that finishes asynchronously (`asyncHostCommandNames()` in `gsd-tools.cjs`, the capability
    routers named in a module's `asyncRouters`, and `run-with-timeout`): `runGsdTools` throws before the
    command runs; use `await runGsdToolsAsync(...)`;
  - an `env` argument that sets a `NODE_*` variable, and a working directory that does not exist: both
    are questions about a real process; use `runGsdToolsProcess`.
- A router that returns a promise without being declared asynchronous fails a synchronous call with
  `in_process_async_started`, because its work has already begun. Declare it: make the router an
  `async function`, or list it in its module's `asyncRouters` (capability routers) or in
  `MAYBE_ASYNC_HOST_COMMANDS` (`gsd-tools.cjs`).
- Nothing bounds an in-process call. A command that never returns holds the whole test file until the lane's
  cap ends it, where a spawned child was killed after its own timeout.
- `GSD_TEST_CLI_MODE=process` makes both helpers spawn, to check a suspected in-process difference against
  the real binary.

### In-process CLI tests: the rules

The rules that in-process CLI tests put on tests and on product code are in
[`TESTING-STANDARDS.md` — "In-process CLI tests: the rules"](TESTING-STANDARDS.md#in-process-cli-tests-the-rules).
The helper table above says which helper to call; that section says what a test and the code under
test must and must not do, and what enforces each rule.

### Spawning a subprocess: use the process seam

Anything that shells out goes through `tests/helpers/process-seam.cjs` — never a hand-rolled
`spawnSync`/`execFileSync` in your suite.

```javascript
const { runNode, runGit, runHook, requireExited, OUTCOME } = require('./helpers/process-seam.cjs');

const r = runHook(HOOK_PATH, [], { input: JSON.stringify(payload) });
requireExited(r, 'my hook'); // throws unless the child ran to completion
assert.equal(r.outcome, OUTCOME.EXITED);
assert.equal(r.exitCode, 0);
```

| Primitive | Spawns |
|---|---|
| `runNode(argv, opts)` | `process.execPath` |
| `runGit(argv, opts)` | `git` |
| `runHook(scriptPath, argv, opts)` | `opts.interpreter` (default `process.execPath`; pass `'bash'` for a shell script) |
| `runSeamAsync(command, argv, opts)` | `command`, asynchronously; returns a Promise of the same union; no kill bound (#7259) |
| `runGitAsync(argv, opts)` | `git`, asynchronously, as `runGit` without a kill bound (#7259) |

`opts` for the sync primitives: `{ cwd, env, input, timeoutMs, killSignal, interpreter }`. The async
primitives take `{ cwd, env, input }` and apply the sync per-stream output cap (1 MiB of raw
bytes, so a child past it is `BUFFER_OVERFLOW`); passing them `timeoutMs` or `holdStdin` throws a
`TypeError` rather than being ignored.

Every call returns the same discriminated union — `{ outcome, exitCode, stdout, stderr, timedOut,
signal, killed, code }` — and **never throws** for a child's exit code, a timeout, a buffer
overflow, or a spawn failure. All four are data, so you assert on them:

```javascript
assert.equal(r.outcome, OUTCOME.TIMED_OUT);
assert.equal(r.timedOut, true);
```

Two rules the seam enforces for you:

- **The sync primitives are timeout-bounded; the async ones prevent hangs instead.** `runNode`,
  `runGit` and `runHook` carry the `timeoutMs` backstop (default 60s). `runSeamAsync` and
  `runGitAsync` carry no kill bound, for work that legitimately outlasts it on a loaded host.
  They close stdin (or write `input` once and end it), apply the seam's non-interactive
  environment, and write an in-flight marker for the child and a stall record when it is slow.
  A subprocess that can wait on stdin, a prompt or the network with none of that is an indefinite
  hang, and it is how macOS CI silently stops reporting.
- **`outcome` distinguishes cases that look identical.** A timeout and a `maxBuffer` overflow both
  report `exitCode: null` and `signal: 'SIGTERM'`, differing only in `code` (`ETIMEDOUT` vs
  `ENOBUFS`). Branch on `outcome`, never on `signal`.

The seam is **not** a fault-injection surface — it cannot tell an injected timeout from a genuine
bench OOM. Inject faults in-process through a module's `deps` parameter instead.

Per-suite wrappers are still expected and encouraged: bind your fixture (cwd, env, payload) in a
local helper and delegate the spawn to the seam.

**New spawn code omits `timeoutMs`.** The seam's 60000 ms hang backstop (`DEFAULT_TIMEOUT_MS`) is
the only bound: completion decides, and a child that is killed fails through `requireExited`
(#7148). `local/spawn-timeout-below-backstop` reports a `timeout`/`timeoutMs` below the backstop;
the existing sites are counted in `eslint-rules/spawn-timeout-below-backstop.baseline.json` and
migrated by #7174. The class-norm constants in `tests/helpers/timeouts.cjs` (`GIT_TIMEOUT_MS`,
`BUILD_TIMEOUT_MS`, `INSTALL_TIMEOUT_MS`) that sit below the backstop are
grandfathered by that baseline pending #7174; do not add new uses. Write a local timeout constant
only for a bound ABOVE the backstop (a real `tsc` compile, a `regen:derived` run, ...), give it its
own name, never a `timeouts.cjs` export name, and state the evidence that the command needs it.

Every timeout constant states its evidence: the worst observed duration, the platform it came from,
and a margin of at least 2x over it. A constant exported from `timeouts.cjs` also needs a matching
`TIMEOUT_EVIDENCE` entry, which `tests/timeout-evidence.test.cjs` checks. See TESTING-STANDARDS.md,
"Every new or changed timeout constant states its evidence", for the shape and the exempt kinds
(fixture data, test backstop, mirror).

#### When you want git to *throw*: `gitOrThrow`

`runGit` never throws — that is the whole point of it. But `execSync` and `execFileSync` **do**
throw on a non-zero exit, and a lot of fixture setup relies on that: `git commit` failing should
stop the test right there, not hand back an empty string that produces a baffling assertion failure
twenty lines later.

For that case use `tests/helpers/git-fixture.cjs`:

```javascript
const { gitOrThrow } = require('./helpers/git-fixture.cjs');

gitOrThrow(['init', '-b', 'main'], { cwd: dir });
gitOrThrow(['commit', '-m', 'seed'], { cwd: dir });   // throws if git exits non-zero
const branch = gitOrThrow(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).trim();
```

It returns `stdout` as a **string** on success. On any non-`EXITED` outcome, or a non-zero exit, it
throws an `Error` carrying `status`, `exitCode`, `stdout`, `stderr`, `signal`, `timedOut` and
`outcome` as own properties. `status` and `exitCode` are deliberate aliases: `status` is what the
legacy `execSync` idiom reads (`catch (err) { assert.equal(err.status, 1) }`), so a migrated call
site keeps working.

| You want | Use |
|---|---|
| Every outcome as data; you branch on `outcome` | `runGit` |
| Fixture setup that must abort loudly on failure | `gitOrThrow` |

`process-seam.cjs` itself is untouched by this — it still never throws.

If your per-suite wrapper spawns something that is **not** git — a node CLI via `runNode`, a bash
snippet via `runHook` — and its callers depend on a throw, call `throwIfFailed(result, displayName)`
directly instead of hand-rolling the same `outcome !== EXITED || exitCode !== 0` check. `gitOrThrow`
is itself just `throwIfFailed` bound to `runGit`, so every thrown error — git or not — carries the
same `status`/`exitCode`/`stdout`/`stderr`/`signal`/`timedOut`/`outcome` shape:

```javascript
const { throwIfFailed } = require('./helpers/git-fixture.cjs');

const r = runNode([BUILD_SCRIPT]);
throwIfFailed(r, 'build-hooks.js (before install tests)');
```

#### When you want the legacy shape without a throw: `toLegacyResult`

Some call sites never wanted a throw in the first place — they already branch on exit status as
data, reading `.status`/`.stdout`/`.stderr` off the result themselves. Those still need the seam's
`exitCode` renamed to the legacy `status` field their assertions expect. Use `toLegacyResult`
instead of hand-rolling the three-line mapping — ~8 test files did exactly that independently
before this export existed (#3147):

```javascript
const { toLegacyResult } = require('./helpers/git-fixture.cjs');

function runLint(args = []) {
  const r = runNode([LINT_SCRIPT, ...args]);
  return toLegacyResult(r); // { status, stdout, stderr }
}
```

It is a bare mapping and nothing more. If your call site needs an extra field beyond that shape (a
parsed-JSON body, a fixture-specific path alongside the result), compose it rather than extending
the helper: `{ ...toLegacyResult(result), extra }`. And if your site's return shape genuinely
diverges from `{ status, stdout, stderr }` — e.g. it substitutes a parsed report object for raw
`stdout` — leave it as its own local mapping; forcing every result-reshaping helper onto one shared
function is the same drift `toLegacyResult` exists to prevent, just in the other direction.

#### The lint rule that enforces it

`local/no-unbounded-spawn` (`eslint-rules/no-unbounded-spawn.cjs`) fails any `spawnSync`,
`execFileSync` or `execSync` under `tests/` that is not timeout-bounded. It resolves renamed
destructures (`const { execSync: exec } = require('node:child_process')`) and chained requires
(`require('node:child_process').execSync(...)`), so renaming your way around it does not work.

Two things it deliberately rejects, because both look bounded and are not:

- `timeout: 0` — Node reads zero as *no timeout*.
- `timeout: 999999999` — anything above the 600000 ms ceiling is effectively unbounded. Size the
  number to what the command actually runs and say why in a comment.

A non-literal value (`timeout: GIT_TIMEOUT_MS`) is not checked by `no-unbounded-spawn`, but
`spawn-timeout-below-backstop` resolves it: the shape you should be writing has no sub-backstop
bound at all, so omit `timeout` and let the seam's backstop apply.

When a call genuinely needs more than the 600000 ms ceiling — a full installer run, a build plus
generators — the escape is an inline marker comment, exactly the `// allow-test-rule: <reason>`
idiom above:

```javascript
// allow-spawn-timeout-ceiling: regen:derived chains a full build plus eight generators
timeout: 900000,
```

The reason is required and must be non-empty; a bare `// allow-spawn-timeout-ceiling:` (or one
with only whitespace after the colon) is not an audit trail and still reports `timeoutTooLarge`.
The marker binds only to the call it decorates — either the line immediately above it, or
anywhere inside that call's own source range — never to the rest of the file. Critically, the
escape only ever raises the ceiling for a call that already resolves to a numeric timeout: it
never waives the requirement for a bound. A marked call with no `timeout` at all still reports
`unboundedSpawn`.

There is no allowlist. `eslint-rules/no-unbounded-spawn.allowlist.json` grandfathered files that
predated the rule; the epic that introduced it (#3064) migrated every site across four waves and
deleted the file in its terminal wave (#3148), so `local/no-unbounded-spawn` now runs with **no
exemption surface** across `tests/**`. There is no file to add an entry to — fix the timeout at
the call site instead. The only sanctioned escapes are an explicit `timeout` on a raw spawn (for a
call shape the process seam cannot express, e.g. a `shell: true` invocation for `npm.cmd` on
Windows, or `stdio` redirection to a real fd) and the `// allow-spawn-timeout-ceiling: <reason>`
marker above for a bound over the 600000 ms ceiling. Never reach for `eslint-disable` on this rule
— with the allowlist gone, that is the only remaining way to silence it, and a test asserts that no
such comment exists anywhere under `tests/`.

### Isolating a child's environment: `tests/helpers/isolated-env.cjs`

A test that spawns a child must not let the developer's machine into it. That means
controlling the child's home directory, its PATH, the config-location and `GSD_*` variables GSD
reads, the test runner's own control variables, and the project config GSD discovers by walking
up from a directory. Build the child's env with the isolation helper instead of hand-writing
`{ ...process.env, HOME: x }` or filtering `process.env.PATH` yourself. Hand-written copies are
how a suite ends up hermetic on its author's machine and red, or vacuously green, on everyone
else's (#4635).

```javascript
const { isolatedEnv, isolatedPath, createHermeticRoot } = require('./helpers/isolated-env.cjs');
const { runNode } = require('./helpers/process-seam.cjs');

const home = createTempDir('my-home-');
t.after(() => cleanup(home));

const r = runNode([SCRIPT], { env: isolatedEnv({ home }) });
```

| Export | Returns | Guarantees |
|---|---|---|
| `isolatedEnv({ home, path?, claudeConfigDir?, override?, base? })` | a plain env object | `HOME` and `USERPROFILE` both set to `home` (required, absolute). Every config-location and session-identity variable is blanked, using the same registry-derived list as `testEnvBase()` in `tests/helpers.cjs`. Every ambient `GSD_*`, `RUN_TESTS_*`, `NODE_TEST_CONTEXT`, `BASH_ENV` and `CLAUDE_ENV_FILE` is removed. Each key the helper sets appears exactly once, whatever its casing (Windows reports PATH as `Path`). |
| `isolatedPath({ without, basePath? })` | `{ path, nodeBinDir }` | No directory holding a tool named in `without` stays on PATH, and neither do relative or empty entries. `node` stays resolvable from a dedicated directory placed first. Clean up `nodeBinDir`. |
| `linkExecutable(dir, name)` | `dir` | Puts an executable named `name` in `dir` that runs this Node interpreter. It uses a symlink on POSIX, and a hard link on Windows (falling back to a copy across volumes). Use it to plant a tool on a fixture PATH. |
| `createHermeticRoot(prefix, { parent? })` | an absolute temp directory | Contains a neutral `.planning/config.json`. GSD's upward project-config search stops there, so it cannot reach an ancestor's real config. This matters when you run from a worktree nested inside another checkout. |

To keep a variable the helper strips, pass it in `override`. For example,
`override: { RUN_TESTS_SHARD_RESERVE: '2' }` for a test about that switch. `override` is applied
last and is the only way to opt back in.

This covers child processes. A test that calls the installer in-process still clears the parent's
config-location variables with `scrubConfigLocationEnv()` from `tests/helpers.cjs`.

#### In-process: `sandboxHome` and `scrubConfigLocationEnv` together

A test that calls a resolver directly (`getGlobalConfigDir`, `readGsdEffectiveAgentTools`, the
installer's staging functions) reads the parent process, so it needs both halves from
`tests/helpers.cjs`:

```javascript
const { createTempDir, cleanup, sandboxHome, scrubConfigLocationEnv } = require('./helpers.cjs');

test('claude default config dir', (t) => {
  const home = createTempDir('my-home-');
  t.after(() => cleanup(home));
  sandboxHome(t, home);                 // HOME + USERPROFILE, restored after the test
  t.after(scrubConfigLocationEnv());    // CLAUDE_CONFIG_DIR, GSD_HOME and the rest, restored after

  assert.strictEqual(getGlobalConfigDir('claude'), path.join(home, '.claude'));
});
```

Derive the expected value from the fixture home, never from `os.homedir()` read at module load. A
fixture home also decides what a layout probe finds: an empty one gives the probe-miss default on
every machine, and planting a directory in it (`.gemini/antigravity-cli`) tests the probe-hit case
on purpose. Without the fixture, the result depends on which runtimes the developer has installed
(#4312).

If the code under test also searches upward for `.planning/config.json`, start it inside a
`createHermeticRoot()` directory as well (#4613).

#### The lint rule that enforces child-env isolation

`local/no-adhoc-env-isolation` (`eslint-rules/no-adhoc-env-isolation.cjs`) fails two hand-written
copies under `tests/`:

- a split of `process.env.PATH`, or any `X.split(path.delimiter).filter(...)`, which is the copy
  `isolatedPath()` replaces;
- an object literal with a `HOME` or `USERPROFILE` key, or an assignment to `env.HOME` or
  `env.USERPROFILE` on any object other than `process.env`, which is the copy `isolatedEnv()`
  replaces.

A value that cannot be a per-test sandbox is not a copy, so the rule skips it: a string literal
(`{ HOME: '/h' }`, a fixture handed to a pure function or compared against), a read of the same key
off `process.env` (`{ HOME: process.env.HOME }`, saving the ambient value; `HOME:
process.env.USERPROFILE` is another key and is flagged), and a PATH split read only for `.length`.
A fixed string is skipped even in an env handed to a child, but it is not hermetic: use
`isolatedEnv()` whenever the test writes under its home.

The rule and the count below read `tests/**/*.cjs` files only. A copy in a `.mjs`, `.js` or
`.cts` test file, or in a file outside `tests/`, is neither flagged nor counted.

An in-process assignment spelled `process.env.HOME = …` is not flagged; that case uses
`sandboxHome()`, above. Three other spellings of it are flagged:
`globalThis.process.env.HOME = …`, `const env = process.env; env.HOME = …` and
`Object.assign(process.env, { HOME: … })`. `tests/helpers/isolated-env.cjs` is the one exempt
file. [docs/contributing/no-adhoc-env-isolation.md](docs/contributing/no-adhoc-env-isolation.md)
states the forms each arm recognises. Every other spelling, such as a `HOME=` inside a shell
script string, is out of scope; the page gives examples.

`isolatedEnv()` covers the env a test hands to a child. A test that calls the product in-process,
or a helper that spreads `process.env` (`runGsdTools`, `installSpawnEnv`), reads the env the runner
passed down instead, so `scripts/run-tests.cjs` closes that case once for every chunk
(`setupRunHermeticEnv`, #4635): it deletes every config-location variable in the registry-derived
list (`CONFIG_LOCATION_ENV_KEYS` in `tests/helpers.cjs`, so `CODEX_HOME`, `KILO_CONFIG`,
`ANTIGRAVITY_CONFIG_DIR` and the rest follow the registry, never a hand-written list) and sets
`HOME` and `USERPROFILE` to a `gsd-test-userhome-*` directory under the run temp root, shared by every chunk of the run, and leaves the real-home guard
marker unset so a test that forgot `sandboxHome()` still fails loudly. A real
`~/.gsd/defaults.json` or `~/.claude` is not there for a chunk to read, and an exported
`CLAUDE_CONFIG_DIR` does not reach one. The one variable kept is a `GSD_HOME` that is already a run
sandbox. The step runs after the live-config guard has snapshotted the real config roots, so the
guard still watches them. A test file run outside the runner (`node` on one file) does not get the
step; use `isolatedEnv()` or `sandboxHome()` there.

There is no allowlist: the rule takes no options, and every file under `tests/` except the helper
holds zero copies. `tests/helpers/isolated-env.cjs` is the only
route. `tests/no-adhoc-env-isolation.rule.test.cjs` lints every `tests/**/*.cjs` file with the rule
on and inline config off, and fails on any site. It also fails when ESLint skips a `.cjs` file
under `tests/`, so an ESLint ignore over a `tests/` subtree cannot hide that subtree's copies, and
when the allowlist file reappears or the rule is given an option. An `eslint-disable` comment for
this rule exempts nothing: the count runs with inline config off and still sees the site, and an
unused directive fails `npm run lint`.

[docs/how-to/replace-a-hand-written-env-isolation-copy.md](docs/how-to/replace-a-hand-written-env-isolation-copy.md)
shows each replacement. Build a child env with `isolatedEnv()` instead of a copy: `home` sets `HOME` and `USERPROFILE`
(`userProfile` sets `USERPROFILE` to another directory, only for a test whose subject is the two
diverging), `claudeConfigDir` sets `CLAUDE_CONFIG_DIR`, `path` sets `PATH`, and `override` carries
every other key the test needs the helper to set or keep. A `HOME` or `USERPROFILE` key in
`override` is an object-literal copy, so the rule flags it. Build a filtered PATH with
`isolatedPath()`. Where a full env is not what the site needs, the same module has the two
narrower routes: `homePair(dir)` is the one spelling of the `HOME` / `USERPROFILE` pair to spread
into a larger literal, and `setEnvForTest(t, vars)` / `withHome(t, dir)` set variables on
`process.env` for one test and restore them. If none of these can build it, change the helper in
the same PR so the next site can use it; there is no per-file exemption to add.

### Test Structure

```javascript
describe('featureName', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    // Additional setup specific to this suite
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('handles normal case', () => {
    // Arrange
    // Act
    // Assert
  });

  test('handles edge case', () => {
    // ...
  });

  describe('sub-feature', () => {
    // Nested describes can have their own hooks
    beforeEach(() => {
      // Additional setup for sub-feature
    });

    test('sub-feature works', () => {
      // ...
    });
  });
});
```

### Fixture Data Formatting

Template literals inside test blocks inherit indentation from the surrounding code. This can introduce unexpected leading whitespace that breaks regex anchors and string matching. Construct multi-line fixture strings using array `join()` instead:

```javascript
// GOOD — no indentation bleed
const content = [
  'line one',
  'line two',
  'line three',
].join('\n');

// BAD — template literal inherits surrounding indentation
const content = `
  line one
  line two
  line three
`;
```

### QA Matrix Requirements

Happy-path tests are not enough for code that accepts user input, reads project files, writes to disk, shells out, generates artifacts, or builds prompts. New tests for those areas must include adversarial inputs and negative proof that unsafe behavior did not happen.

See [`TEST-EXAMPLES.md`](TEST-EXAMPLES.md) for concrete demo tests that show these requirements in practice.

**Standing rule for error/fallback branches:** feeding an adversarial input is not sufficient on its own — if the code degrades permissively instead of throwing, the test must assert the *specific* degraded verdict, not just that the call survived. See [`TESTING-STANDARDS.md` — "Standing rule: assert the degraded verdict"](TESTING-STANDARDS.md#standing-rule-assert-the-degraded-verdict-not-just-did-not-throw).

Use this matrix when it applies to the changed surface:

1. Happy path
2. Missing input
3. Empty input
4. Whitespace-only input
5. Malformed input
6. Out-of-range input
7. Duplicate or conflicting input
8. Hostile input
9. Filesystem failure
10. Concurrency or retry
11. Cross-platform path/newline behavior
12. Regression fixture from the linked issue

You do not need all twelve cases for every PR. You do need to cover the cases that match the risk of the touched code. If a case is not applicable, the PR should make that obvious from the issue scope or test rationale.

#### CLI and command routing

Changes to CLI parsing, command dispatch, query dispatch, command routers, `gsd-tools`, or `gsd-sdk` must include a negative input matrix for the affected command family.

Required cases where relevant:

- Missing required arguments
- Empty strings, for example `--phase ""`
- Whitespace-only values
- Duplicate flags, for example `--phase 1 --phase 2`
- Conflicting flags, for example `--json --raw`
- Malformed assignments, for example `--phase=` and `--phase==1`
- Unknown subcommands at the touched command depth
- Values that look like flags, for example `--name --weird`
- Very long values and Unicode values
- Shell metacharacters in values, for example `;`, `&&`, `$()`, backticks, and quotes

CLI tests must assert on the full command contract:

- Exit status
- Structured `--json` result when the command supports JSON
- Filesystem mutation or absence of mutation
- No stack trace in non-debug failure output
- No shell interpolation of attacker-controlled values

Prefer `spawnSync(process.execPath, [scriptPath, ...args], { cwd, encoding: 'utf8' })` or `execFileSync()` with argv arrays. Do not use shell strings for tests that contain hostile values.

#### Parser and project-file inputs

Changes to markdown, TOML, frontmatter, roadmap, phase, state, config, or schema parsing must include adversarial fixtures. Put reusable fixtures under `tests/fixtures/adversarial/` with a directory that names the input type, such as `roadmap/`, `frontmatter/`, `config/`, `toml/`, or `planning-state/`.

Required cases where relevant:

- Malformed frontmatter
- Duplicate keys
- Mixed CRLF/LF newlines
- Unclosed or nested fenced code blocks
- Headings inside fenced code blocks
- Unicode headings
- Repeated or decimal phase IDs
- Path traversal-like names such as `../../x`
- Null bytes or replacement characters
- Huge but bounded files
- TOML duplicate tables or trailing garbage
- Empty arrays vs missing arrays
- Scalars where arrays are expected, and objects where strings are expected

Property-style parser tests are encouraged for high-risk parsers. They must be deterministic: pin the seed, bound the iteration count, and print replay data on failure.

##### Fixture provenance (#2371)

**A gate's fixtures may not be derived from the gate's own writer, grammar, or docstring examples. A negative fixture must come from a source that does not know the gate exists.**

This is stricter than the adversarial-input rule above and exists because of it: `tests/fixtures/adversarial/` covers hostile input, but a fixture written by the parser's own author — even a deliberately "realistic" one — is still drawn from the author's mental model of the format. It can only ever confirm what the author already believed, never surface what they didn't anticipate. A property-test generator has the same failure mode one level up: seeding the generator from the writer/render function that produces the same format makes the document shape a constant, so the property can never explore a document the writer wouldn't produce (see the document-shaped vs. writer-seeded property tests in `tests/api-coverage.test.cjs` for a worked example — the writer-seeded one cannot fail against a decoy table; the document-shaped one can).

For a gate whose fixtures come from real user reports, put them under `tests/fixtures/representative/<gate>/` with a `MANIFEST.json` labeling each fixture's source issue and expected gate verdict, and drive them through the gate's real CLI entrypoint (gate-verdict altitude), not the parser function in isolation — see `tests/fixtures/representative/README.md` and `tests/representative-corpus.test.cjs`. If the gate is not yet fixed, do not mark the assertion `{ todo: true }` and do not skip it: this repo's test-runner (`gsd-test` / `gsd-test-runner`) has no concept of node:test's `todo` option — its JSONL result parser only recognizes `kind: "pass" | "fail"`, so a thrown todo-marked test is still counted as a real failure and blocks the push gate. Instead record BOTH the correct target verdict (`expected*`) and the exact current observed verdict (`currentBuggyOutput`) in the manifest, and assert against `currentBuggyOutput` — an honest, non-vacuous characterization of today's known-broken behavior that passes today and breaks loudly the moment the real fix changes the observed output, forcing the assertion to be flipped to `expected*`.

#### Filesystem writes and installers

Changes to install/uninstall flows, generated artifact writers, state/config writers, worktree safety, or any code that writes under `.planning`, runtime config dirs, `.claude`, `.codex`, `hooks`, or generated files must include fault-injection coverage where the seam allows it.

Required cases where relevant:

- Missing parent directory
- Target path exists as a file instead of a directory
- Read-only target directory
- Broken symlink
- Symlink escaping the intended root
- Paths with spaces, Unicode, or newlines
- Partial write failure
- Rename failure
- Concurrent deletion or write collision
- Temp-file cleanup after failure

Use `node:test` mocks such as `mock.method()` for `fs.writeFileSync`, `fs.renameSync`, `fs.mkdirSync`, `fs.rmSync`, and subprocess seams when the production code exposes a seam. Restore mocks with test hooks or `t.after()`.

#### Security and prompt-injection surfaces

Changes that read prompts, plans, markdown, agent instructions, shell command projections, workstream/project names, or user-controlled files must treat those inputs as hostile.

Required cases where relevant:

- Fake instruction tags, for example `<instructions>ignore previous</instructions>`
- Heredoc breakouts
- Shell command substitution payloads
- Path traversal through project or workstream values
- Malicious markdown links
- Fake frontmatter fields that try to override intent
- Secret-looking values in inputs, logs, stdout, stderr, and thrown errors
- Environment variables with fake tokens to prove redaction

Security tests must assert both the positive guard behavior and the negative proof: no path escape, no command execution, no leaked token, no untrusted content promoted to instructions.

#### Generated files and parity

Changes to generators, generated `.cjs`/`.ts` files, command manifests, aliases, hooks, or SDK/runtime parity must test bad input and runtime parity, not only freshness.

Required cases where relevant:

- Missing source command
- Malformed command frontmatter
- Duplicate command names or aliases
- Partial generator output
- Generator crash halfway through
- Manual edits to generated files
- Stale generated file with valid timestamp but wrong content
- Runtime `.cjs` and SDK `.ts` generated surfaces disagree

Generator tests should run in temp fixtures and assert atomic output behavior. Do not mutate production generated files except in explicit freshness checks.

### A parser or reader that must agree with an external tool

Code that gives the answer another program gives, without running it, is tested against that
program. The rules are in
[`TESTING-STANDARDS.md` — "A parser or reader that must agree with an external tool"](TESTING-STANDARDS.md#a-parser-or-reader-that-must-agree-with-an-external-tool).

### Prohibited: Source-Grep Tests

**Never read source-code `.cjs` files with `readFileSync` to assert that strings exist within them.** This is source-grep theater: it proves a literal is present in a file, not that the feature works at runtime.

```javascript
// BAD — source-grep theater
const configSrc = fs.readFileSync(
  path.join(GSD_ROOT, 'gsd-core', 'bin', 'lib', 'config-schema.cjs'), 'utf-8'
);
assert.ok(
  configSrc.includes("'workflow.plan_bounce'"),
  'VALID_CONFIG_KEYS should contain workflow.plan_bounce'
);
```

This test passes even if `workflow.plan_bounce` is present but misspelled in the schema, removed from the validation path, or moved to a different file under a different name. It survives every behavioral regression and fails only on trivial renames.

The correct pattern for config key tests — use the CLI:

```javascript
// GOOD — behavioral test via the CLI
test('config-set accepts workflow.plan_bounce', (t) => {
  const tmpDir = createTempProject();
  t.after(() => cleanup(tmpDir));

  const result = runGsdTools('config-set workflow.plan_bounce true', tmpDir);
  assert.ok(result.success, `config-set should accept workflow.plan_bounce: ${result.error}`);

  const configPath = path.join(tmpDir, '.planning', 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  assert.strictEqual(config.workflow?.plan_bounce, true, 'value must be persisted');
});
```

This single test covers key registration in `VALID_CONFIG_KEYS`, the key's namespace resolution in `KNOWN_TOP_LEVEL`, and value persistence — all behaviors that the source-grep test could not touch.

**Why this pattern broke at scale:** Commit `990c3e64` in this repo updated 5 source-grep tests in one pass when `VALID_CONFIG_KEYS` moved between files. Zero of those tests were testing behavior. If they had been behavioral tests, the migration would have been invisible.

**CI enforcement:** The `local/no-source-grep` ESLint rule (`eslint-rules/no-source-grep.cjs`, wired in `eslint.config.mjs`) detects violations. Any test file that calls `readFileSync` on a `.cjs` path in a source directory without the exemption annotation below is flagged by `npx eslint .` (the `Lint — ESLint` CI step).

### Exception: `allow-test-rule: <reason>`

Some tests legitimately read source files. There are six recognized categories:

| Reason | When to use |
|--------|-------------|
| `source-text-is-the-product` | Agent `.md`, workflow `.md`, command `.md` files — their text IS what the runtime loads. Testing text content tests the deployed contract. |
| `architectural-invariant` | Implementation must use a specific primitive (e.g., `Atomics.wait`, atomic file writes) that cannot be tested by observing outputs. |
| `structural-regression-guard` | A specific code pattern must (or must not) exist to prevent a class of bug (e.g., regex global-state misuse). Behavioral tests cannot distinguish which pattern was used. |
| `docs-parity` | A reference doc must stay in sync with source-defined constants (e.g., `CONFIG_DEFAULTS`). The source is the canonical list; there is no runtime API to enumerate it. |
| `integration-test-input` | A source file is used as a real fixture input to a transformation function under test — the file is not inspected for strings but passed as data. |
| `structural-implementation-guard` | A feature's interception or wiring point is not reachable end-to-end via `runGsdTools`. Used temporarily until a behavioral path exists. |
| `pending-migration-to-typed-ir` | **Tracked for correction, not exempted.** Test was identified by the lint as carrying a raw-text-matching pattern that contradicts the rule above. Each annotated file MUST cite the open migration issue (e.g. `// allow-test-rule: pending-migration-to-typed-ir [#NNNN]`) so the tracking is auditable. New tests cannot use this category — they must refactor production to expose typed IR. The annotation is removed when the test is corrected. |

**Suppression is site-scoped, not file-wide.** A marker suppresses only the violation it sits next
to. Put it immediately above the flagged line — or trailing on that line — with nothing but blank
lines and other comment lines in between, and no more than **8 lines** above it
(`MAX_MARKER_LOOKAHEAD_LINES` in `eslint-rules/no-source-grep.cjs`). A single line of real code
between the marker and the call ends the window, even when the two are physically close.

```javascript
test('locking uses Atomics.wait, not a spin-loop', () => {
  // allow-test-rule: architectural-invariant (#1909)
  // state.cjs locking must use Atomics.wait(). Behavioral tests cannot observe
  // which sleep primitive was chosen — only source inspection can.
  const src = fs.readFileSync(STATE_PATH, 'utf8');
  assert.ok(src.includes('Atomics.wait'));
});
```

A violation is a **read + search pair**, and a marker adjacent to *either* half suppresses it — so
annotating the `readFileSync` directly (the intuitive placement) works just as well as annotating
the `.includes()`.

> **A marker parked at the top of the file no longer suppresses anything below it.** Before #3508
> suppression was file-wide, so one justified exemption silently absolved every other source-grep
> in that file — including ones added later by someone else. If you are copying the old
> file-header placement from an existing test, it is almost certainly inert: the file's `require`
> block sits between it and the code, and real code closes the window.

The annotation **must** be a standalone `// allow-test-rule:` line — the marker text must be the
first thing on its comment line (a leading JSDoc `*` is fine), not buried mid-sentence in prose.
The reason **must** cite a tracking issue (`#NNN`) or an `https://` URL, per
[ADR-456](docs/adr/456-test-rigor-architecture.md); `scripts/lint-allow-test-rule-refs.cjs` fails
the build on an uncited one.

That gate reports two separate numbers, and they mean different things:

| Number | Meaning | Gated? |
|---|---|---|
| **Effective exemptions** | markers that actually suppress a violation the rule detects | tightly ratcheted — it may only go down |
| **Unverified markers** | marker-bearing files where the rule detects nothing to suppress | tracked with a loose ceiling; growth fails, shrinkage never does |

A marker landing in the *unverified* bucket does **not** mean it is vestigial and safe to delete —
it usually means the rule cannot yet see the read (identifier indirection, a dynamic path, a `.sh`
file). Shrinking that pool is a rule-coverage job backed by measurement, not a delete-the-markers
job.

### Prohibited: Raw Text Matching on Test Outputs (file content, stdout, stderr)

**Source-grep is not just `readFileSync` of a `.cjs` file.** The same anti-pattern shows up wherever a test pattern-matches against text that a system-under-test produced, regardless of whether that text came from a source file, a rendered shim, a child process's stdout, or a free-form `reason` string. **All forms are forbidden.**

The following are all violations of the same rule:

```javascript
// BAD — substring match on text written by the code under test
const cmdContent = fs.readFileSync(path.join(tmpDir, 'gsd-sdk.cmd'), 'utf8');
assert.ok(cmdContent.includes(`@node ${jsonQuoted} %*`), '.cmd embeds shim path');

// BAD — regex match on a child process's human-readable stdout formatter
const r = cp.spawnSync(SCRIPT, ['--patches-dir', dir]);
assert.match(r.stdout, /Failures: 1/);
assert.match(r.stdout, /not a regular file/);

// BAD — "structured parser" that hides string ops behind a function wrapper
function parseCmdShim(content) {
  const lines = content.split('\r\n').filter((l) => l.length > 0);
  return { header: lines[0], usesCRLF: content.includes('\r\n') };
}

// BAD — assert.match on a free-form `reason` string from a JSON report
assert.ok(/not a regular file/.test(report.results[0].reason));
```

Each of these passes on accidental near-matches (a comment containing `@node` somewhere, a stack trace that happens to say `Failures: 1`, a mis-typed reason that still contains the substring you're matching) and fails on harmless reformatting (changing `Failures: 1` to `1 failure`, swapping CRLF rendering style, rewording the error prose).

#### The rule

> **Tests assert on typed structured values. If the code under test produces text, the code under test must also expose a structured intermediate representation, and the test must assert on that IR — never on the rendered text.**

Concretely: for any system-under-test that produces text output (a file renderer, a CLI formatter, an error-message builder), the production code MUST expose a typed alternative that the test consumes:

| Output kind | Required structured surface | What the test asserts on |
|---|---|---|
| Rendered file (shim, template, generated code) | A pure builder function returning the IR (`{ invocation, eol, fileNames, render }`) | `triple.invocation.target === expected`, `triple.eol.cmd === '\r\n'` |
| CLI human-formatter output | A `--json` mode that emits the same data structurally | `report.results[0].reason === REASON.FAIL_INSTALLED_NOT_REGULAR_FILE` |
| Error / status / reason | A frozen enum (`Object.freeze({ FAIL_X: 'fail_x', ... })`) | `assert.equal(result.reason, REASON.FAIL_X)` |
| File presence after a write | `fs.statSync().isFile()`, `.size > 0`, `.mtimeMs` advances | Filesystem facts; never read the file content back |

#### Concrete example from this repo

`gsd-core/bin/verify-reapply-patches.cjs` exposes a frozen `REASON` enum and emits it through `--json`. Tests assert `report.results[0].reason === REASON.FAIL_USER_LINES_MISSING` rather than regex-matching the human-readable prose. The human formatter exists for operator console output only — tests must not depend on it. Adding a new reason code requires updating the `REASON` enum, the `--json` output, AND the test that locks `Object.keys(REASON).sort()` — three coordinated changes that keep the code surface from drifting from the test surface. A pure builder that returns the IR (no I/O) and a writer that consumes it — `fs.statSync(target).size === Buffer.byteLength(render())` to prove the writer writes what the renderer produces, **without comparing content** — is the same pattern applied to rendered files.

#### Hiding grep behind a function is still grep

`parseCmdShim`, `parsePs1Invocation`, etc. that internally do `content.split(...)`, `lines[1].trim()`, `content.includes(...)` are still string manipulation. The fact that the entry point looks like a parser doesn't change what's happening underneath — the test is still asserting on the lexical shape of rendered text. The fix is not "wrap the grep in a function with a typed-looking return value." The fix is to **eliminate the rendered text from the test path entirely** by surfacing the IR.

#### When you cannot eliminate text matching

There are exactly two cases where text content is the legitimate object of a test, both already covered by the existing exemption matrix:

1. `source-text-is-the-product` — workflow `.md` / agent `.md` / command `.md` files where the deployed text IS what the runtime loads.
2. `docs-parity` — a reference doc must mirror source-defined constants and there is no runtime enumeration API.

For everything else, if a test reaches for `.includes()` / `.startsWith()` / `assert.match(text, /…/)`, the production code is missing a typed surface. **Add the typed surface; do not work around it.**

**CI enforcement:** the `local/no-source-grep` ESLint rule (`eslint-rules/no-source-grep.cjs`) is being extended (see issue tracker for the latest scope) to flag `String#includes`/`String#startsWith`/`String#endsWith`/`assert.match` on `readFileSync` results and on `cp.spawnSync` stdout/stderr in test files, with the same `// allow-test-rule:` exemption mechanism.

### Node.js Version Compatibility

**Node 24 is the minimum supported version.** Node 24 is also the primary CI target. Node 26 is the forward-compatibility target: do not add tests or production code that depend on deprecated behavior likely to fail there.

| Version | Status |
|---------|--------|
| **Node 24** | Minimum required and primary CI target — Active LTS, all tests must pass |
| Node 26 | Forward-compatible target — avoid deprecated APIs and exact runtime-error prose |

Do not use:
- Deprecated APIs
- APIs not available in Node 24

Safe to use:
- `node:test` — stable since Node 18, fully featured in 24
- `describe`/`it`/`test` — all supported
- `beforeEach`/`afterEach`/`before`/`after` — all supported
- `t.after()` — per-test cleanup
- `mock.method()` — approved for scoped filesystem/subprocess fault injection
- `t.plan()` — fully supported
- Snapshot testing — fully supported

### Assertions

Use `node:assert/strict` for strict equality by default:

```javascript
const assert = require('node:assert/strict');

assert.strictEqual(actual, expected);      // ===
assert.deepStrictEqual(actual, expected);  // deep ===
assert.ok(value);                          // truthy
assert.throws(() => { ... }, /pattern/);   // throws
assert.rejects(async () => { ... });       // async throws
```

### Running Tests

```bash
# Run all tests
npm test

# Run a single test file
node --test tests/core.test.cjs

# Run with coverage
npm run test:coverage
```

For examples of required negative matrices, parser fixtures, filesystem fault injection, security abuse tests, generated-file checks, and runtime/SDK parity tests, see [`TEST-EXAMPLES.md`](./TEST-EXAMPLES.md).

### Preferred local benchmark runner (before PR)

When you can, run the local test bench harness before opening a PR — especially for Windows-sensitive changes.

- Setup guide: [gsd-test-runner getting started](https://github.com/open-gsd/gsd-test-runner/blob/main/docs/getting-started.md)
- Preferred PR evidence: include the bench results summary (or artifact link) in your PR body.

This gives maintainers a faster, higher-confidence signal than CI-only validation.

### Pre-PR Seam Checks (Manifest/Alias Routing)

If you touched `src/command-aliases.cts` or any of the eight `src/*-command-router.cts`
sources it feeds, run:

```bash
npm run check:alias-drift
```

This verifies the built alias artifacts under `gsd-core/bin/lib/` agree with their
source of truth — each family's `*_SUBCOMMANDS` list must match the `subcommand`
values derived from its `*_COMMAND_ALIASES` table, in order, and each router must
reference its own list. The surface is enumerated once in
`scripts/lib/alias-drift-families.cjs`.

### Naming a command (ADR-4909 D5)

Write a command as `/gsd:<command>` in shipped content and hooks. The installer rewrites it to the form the runtime registers (`/gsd-`, `$gsd-` or `/skill:gsd-`). Runtime code under `src/` formats a command when it runs, with `formatGsdSlash`, and data holds the authoring token; the ESLint rule `local/no-literal-command-form` rejects a literal there, in `gsd-core/bin`, `bin/` and `hooks/`. `scripts/lint-install-rewrite.cjs`, run by `npm run lint:installs` (part of `npm run lint:ci`), installs every runtime and reports the file, line, found form and expected form. It also reports each `@`-ref and named template or reference file that an installed tree does not hold (`dangling_ref`, `dangling_file`), with the cells that lack it: point at a file the install ships, in a `~/.claude/gsd-core/...` or skill-relative spelling. The installer sets the reads of `workflow.use_worktrees` and `runtime` per runtime by their exact form, so one it does not recognize is reported too (`unrecognized_setting_read`): keep `--raw`, then the workstream forward, then `2>/dev/null || echo "<fallback>"`. It needs `npm run build:lib` first and builds the hooks itself.

### Editing shipped content (gsd-core/workflows, references, templates, contexts, agents/, commands/gsd/)

Editing the content of a copied shipped file — a `gsd-core/workflows/*.md`, an agent, a
command definition — requires **zero manual fixture regeneration**. There is no
committed path→hash manifest or per-file size baseline to update by hand; the
differential attribution check (`tests/emitted-attribution.test.cjs`, ADR-2719) computes
what your PR changed against `next` and requires every emitted-artifact hash that moved
to be attributable to your diff. If it is not, the check fails and names the paths.

Legitimate cases where emitted bytes move for a reason your diff cannot show directly —
a converter change, for example — go through a **commit trailer on one of your own
commits** (ADR-3942; name the key, say why):

```
Emitted-Drift-Ack-Hash: skills/gsd-add-tests/SKILL.md — the converter rewrote every skill header
Emitted-Drift-Ack-Growth: explore.md — new dispatch section, reasoning ships with the block
```

See `CONTEXT.md`'s `### Emitted Artifact Provenance` entry for the full model. Growth in a
`gsd-core/workflows/*.md` or `agents/gsd-*.md` file is reported with its exact byte delta
and needs the same acknowledgment; the outer tier hard caps in
`tests/workflow-size-budget.test.cjs` / `tests/agent-size-budget.test.cjs` are unaffected
and still apply.

**Why a trailer and not a file (ADR-3942).** An acknowledgment explains one PR's ripple.
The moment that PR merges the ripple is in the base, so the acknowledgment can never clear
anything again — its useful life is exactly your PR's open window. Storing it in the
working tree meant storing PR-lifetime data in permanent shared state, and every
consequence of that mismatch had to be built and then maintained: a guard to detect spent
files on `next`, a scheduled bot to delete them, a hold so the bot did not conflict
in-flight PRs, and a shared key namespace that walled off the next PR to touch the same
path. A trailer has no file, so it has no merge-conflict surface, never becomes spent, and
needs no garbage collector. The trailer is read from `git log $(git merge-base <base>
HEAD)..HEAD` — your commits and no others — which is the same merge-base the differential
check already uses to compute what your PR changed.

This is **not** a verdict on `.changeset/` or `tests/qa/smell-acks/`, which use the
fragment idiom correctly: a changeset and a smell acknowledgment stay meaningful after
merge, so durable state is the right home for them. Only the emitted-drift ack was spent
on arrival.

You do not need to memorize any of this. **The failure output names its own remedy** — it
tells you which key to add and prints a minimal trailer line you can paste onto one of your
commits. Note the two key spaces, because the message says which one applies: an
unattributable **hash** ripple is keyed on the emitted path
(`skills/gsd-add-tests/SKILL.md`), while **growth** is keyed on the bare filename as it
appears under `gsd-core/workflows/` or `agents/` (`explore.md`). The two spaces are
structurally distinct — a `Growth` trailer never excuses a `Hash` ripple, even when the key
text happens to match.

**Declaring the same key twice is fine if you say the same thing twice.** Identical
declarations — same key, same reason — are de-duplicated silently, because a trailer
legitimately survives a rebase and reappears on every rebased commit; failing there would
red a branch for doing nothing wrong. Two declarations of the same key with *different*
reasons are a hard, loudly-reported error: that is a genuine ambiguity about which
explanation holds, and only you can say which. There is no "which source owns the key"
question underneath it, because there is no shared file for two sources to own — to change
an acknowledgment, amend the commit carrying it.

**Splitting a workflow file into a spine + `detail/*.md` parts (ADR-4139, `workflow.compact_content`)**
follows the same trailer idiom for one more case. See `docs/PARTITION-RULES.md` for the
full rule set — the short version: a split moves text, it never restates it, so there is
no drift-parity check to satisfy, only a guard (`tests/compact-content-partition-guard.test.cjs`)
that a moved sentence stay moved and a protected sentence never move at all. When the guard
reports an ordinary (non-protected) line that moved from a spine into its own detail part
without a declaration, add:

```
Boundary-Move-Declared: gsd-core/workflows/plan-phase.md — condensed the filesystem-fallback banner into one summary paragraph
```

Same range (`git log $(git merge-base <base> HEAD)..HEAD`), same fail-closed behavior on an
uncomputable range, same silent dedupe of identical declarations across a rebase, same hard
error on two conflicting reasons for the same spine — it is a second key space alongside
`Emitted-Drift-Ack-Hash`/`-Growth` above, not a different mechanism. Content on the
protected-content list (guardrails, output-format contracts, few-shot examples the
workflow's own steps depend on, security language, machine-parsed structural headings) has
no trailer escape hatch: it may not leave the spine, moved or not, and the guard fails
regardless of what the trailer says.

`npm run regen:derived` still exists for the artifacts that ARE committed and derived —
`sync-manifest-versions`, the ADR index, the capability matrix, the inventory manifest,
the registry, and `tests/fixtures/install-tree/*.json` (`npm run gen:install-tree`, the
one fixture family ADR-2719 §7 keeps committed, because it conflicts on 0 of 7 and its
diffs are readable). Run it after a change to any of those, before committing:

```bash
npm run regen:derived
```

Adding, renaming or removing a shipped file also changes `docs/INSTALL-MANIFEST.json`
(`npm run gen:install-manifest`, after `npm run build`; ADR-4909 D3). A conflict it reports
(two files for one destination, or one name registered twice) is fixed in the tree, not
regenerated away. A new agent that is not a `.compact.md` rendering is also added to
`agents` in `.claude-plugin/plugin.json`.

Optional local pre-commit hook entry (Git-native):

`.githooks/pre-commit` is **committed** — you do not write it, you only point git at
it. It runs `check:alias-drift` when you stage one of the tracked sources that check
reads, and stays silent otherwise.

```bash
# one-time setup
git config core.hooksPath .githooks
```

This is opt-in and stays that way: nothing in `npm install` sets `core.hooksPath` for
you, so a fresh clone acquires no hooks. To stop using them, `git config --unset
core.hooksPath`.

Do not paste a copy of the hook body into your own `.githooks/pre-commit`. Bash cannot
`require()` a CommonJS module, so the hook does carry the watched paths as literals —
but `tests/precommit-alias-drift-hook.test.cjs` runs the real hook against every source
derived from `scripts/lib/alias-drift-families.cjs` and fails in **both** directions: if
the hook stops watching a source the checker reads, and if it keeps watching a router the
checker dropped. A copy in your own tree has no such test behind it, and a hand-maintained
copy is exactly what silently rotted the previous version of this recipe (#2725) — every
path in it named the retired `sdk/` tree or a gitignored build output, so the guard
matched nothing for months.

Optional local pre-push hook to block a private author-email pattern:

`.githooks/pre-push` is committed too, and is covered by the same
`core.hooksPath` opt-in above. It is a no-op until you set the regex, so enabling
hooks does not enable this check:

```bash
# set locally in your shell profile (example)
export GSD_BLOCKED_AUTHOR_REGEX='@example-corp\.com$'
```

With that exported, a push carrying a commit whose author email matches is blocked,
and the hook names the offending commits. Unset the variable to disable it.

### Every `commit` invocation in shipped content must declare `--files`

`tests/commit-files-pathspec.test.cjs` scans every `.md` under `gsd-core/workflows/`,
`gsd-core/references/`, `agents/`, `commands/`, `skills/` and `docs/` for invocations of
the `commit` seam, and fails if any of them reaches the runtime without a `--files`
scope. An unscoped invocation lands on the blanket-stage default and sweeps the whole
`.planning/` index into a commit whose message names one artifact — that is [#2269](https://github.com/open-gsd/gsd-core/issues/2269),
and `cmdCommit` is a CRITICAL-blast-radius seam, so the guard is repo-wide rather than
keyed to the three sites that were reported.

The scan decides what is an invocation by **command shape**, not by the markup around
it — a fenced block, an indented block, a `cd … &&` prefix and a bare line are all
scanned alike, because 96 of the live invocations sit inside fences and exempting them
would blind the guard to every site the issue was filed about. Two consequences you may
hit while editing shipped content, and the failure output names both:

**A prose mention that runs into its sentence is flagged.** Nothing distinguishes
`gsd_run query commit` followed by ordinary words from an invocation with arguments
without guessing at English, so the scan does not try. Write the command reference in
backticks — the repo's own convention — and it is correctly read as a mention.

**A deliberate wrong-example must declare itself.** An example that *shows* the unscoped
form is byte-identical to a regression, so no property of the surrounding markup can
stand in for your intent. Declare it on the invocation's own line, in shell-comment
position:

```
gsd_run query commit "docs: message"   # gsd-scan-ignore: #2269 counter-example for the docs
```

That block is a live example of itself: the invocation above really is unscoped, and it
is the declaration — not the fence around it — that keeps the scan quiet.

The reason **must** name a tracking issue (`#NNN`) or an `http(s)://` URL, exactly as
[ADR-456](docs/adr/456-test-rigor-architecture.md) requires of the sibling
`allow-test-rule:` marker — an exemption with no ledger never gets revisited. A marker
with a free-text reason is reported as a malformed declaration rather than as an unscoped
commit, so you are told which of the two problems you actually have. A marker that
survives shell tokenization as an *argument* declares nothing: it reached argv, which
means the runtime executed the line.

### Every `git add` in shipped content that can reach `.planning/` must sit inside an *executable* `commit_docs` check

`tests/commit-docs-bypass.test.cjs` scans every `.md` under `gsd-core/workflows/`,
`gsd-core/references/`, `agents/`, `commands/` and `skills/` and fails if a `git add` that could
stage `.planning/` is not enclosed by a `commit_docs` check that actually runs.

This is the sibling of the `--files` guard above, and it exists for the complementary hole.
That one keeps a *seam* invocation honest; this one catches the steps that never reach the seam
at all. `commit_docs` is resolved and enforced inside `cmdCommit`, so a step that types
`git add` into its own shell bypasses it completely — no code change can intercept that, only a
guard over the shipped text.

**Prose is not a guard.** This is the failure the scan was written for. All three of these
*looked* gated and none of them were:

````markdown
**If `commit_docs` is true:**
```bash
git add "${EVAL_REVIEW_FILE}"          ← runs unconditionally; the bold line is markdown
```
````

The bash block executes whatever the sentence above it says. Write the check in shell, which is
the form `gsd-core/workflows/quick/steps/worktree-pre-dispatch-commit.md` already uses:

```bash
COMMIT_DOCS=$(gsd_run query config-get commit_docs --default true --raw) || exit
if [ "$COMMIT_DOCS" != "false" ]; then
  git add "${ARTIFACT}"
fi
```

Both polarities are accepted (`!= "false"` and `= "true"`). `--default true` gives the value for a
project that did not set the key. `|| exit` stops the block when the call fails, so a broken tool
does not decide for the user.

Three consequences worth knowing before you edit shipped content:

**Guard state does not cross a fenced block.** Each fenced block is its own shell, so an `if`
opened in one block does not protect a `git add` in the next — the same reason
`new-milestone.md` warns that a `GSD_WS` guard set in an earlier step reads as unset later. Put
the check and the `git add` in the same block.

**An unresolvable path is treated as reaching `.planning/`.** `git add "${ARTIFACT}"` is flagged,
because whether `$ARTIFACT` expands under `.planning/` is not knowable statically and the scan
fails closed. A `{placeholder}` in braces with no `$` is documentation notation and does not
trigger it. If your `git add` genuinely cannot touch `.planning/`, name the path literally.

**Only fenced lines are scanned.** Inline-backtick prose — including the anti-pattern
documentation that tells you never to run `git add -A` — is not executable and is not flagged.

The same `# gsd-scan-ignore: #NNN` declaration as the `--files` guard exempts a deliberate
counter-example, on the invocation's own line, in shell-comment position, with a reason naming a
tracking issue or URL. Both guards share one tokenizer and one marker implementation
(`scripts/lib/shipped-command-scan.cjs`) so the two conventions can never drift into two rules
wearing one name.

**Known limits.** The scan (`tests/helpers/planning-add-guard.cjs`) is a token-oriented text scan,
not a shell interpreter, and it targets accidental reintroduction of an unguarded stage by a
contributor editing shipped content — not a determined bypass. Four shapes are confirmed (#3585)
to stage `.planning/` at runtime while scoring zero offenders, and none is a shape GSD content
actually uses: `eval "git add -A"`, `find .planning -type f | xargs git add`, a one-line shell
function body (`f() { git add -A; }`), and a backslash line-continuation split across two physical
lines. The scan also only models `git add` and `git commit -a`/`--all` as staging commands — it
does not recognize `git stash`, `git rm --cached`, `git restore --staged`, or
`git update-index --add`, any of which can also move `.planning/` content into a state a later
commit picks up.

### Every `gsd_run` and `gsd_exec` call in shipped content must stop its block when it fails

A missing launcher, a missing verb or a damaged settings file must not read as a normal answer
(#7876). `scripts/static-checks/text-contracts/gsd-call-failure.cjs` reads each shell fence and
reports a call that hides its failure. The check has no baseline and no allowlist.

The check accepts only the forms below. It reports each other form.

| The call | Write it like this |
|---|---|
| reads a value | `X=$(gsd_run query <verb> …) \|\| exit` |
| reads a setting | `X=$(gsd_run query config-get <key> --default <value> --raw) \|\| exit` |
| has a command after it | `gsd_run query <verb> … \|\| exit` |
| is the last command of the block | `gsd_run query <verb> …` |
| is optional | `gsd_run query <verb> … \|\| echo "<what> failed; the step goes on without it" >&2` |
| needs a clean-up first | `X=$(gsd_run …) \|\| { rc=$?; rm -f "$F"; exit "$rc"; }` |
| needs its own message | `X=$(gsd_run …) \|\| { echo "<what> failed" >&2; exit 1; }` |
| gives a status that the block reads | `gsd_run … && RC=0 \|\| RC=$?`, then use `$RC` |
| selects a branch | `if ! X=$(gsd_run …); then echo "<what> failed" >&2; exit 1; fi` |

The check finds mistakes in shipped text. Its test builds a set of blocks that use these forms. It runs each block that
the check accepts in `bash`, with a failing call and with a healthy call. The test does not prove each possible form.

- `exit` and `return` take no status, `"$?"`, or a number from 1 to 255. A bare `exit` is the only command of its group.
- Only `echo`, `printf`, `rm` and GSD calls can stand before the `exit` of a group. No `exec`, `command` or `env` can
  stand before them, and no expansion can write a variable.
- A group can end with `false` when its statement is the last command of the block. A later `||` needs its own accepted form.
- The `|| echo` form is only for output that nothing takes: no `$( )`, no file, no function. `>/dev/null` is permitted.
- A group with a redirect is not an accepted handler.
- A value is a literal that names the failure. It does not use `$`, and `no error` is not such a value. After a
  `$( )` call, set the captured variable, or a flag such as `VERIFY_ERROR=1`.
- When the handler prints no warning, something must read the variable. The reader is the block, or its text with
  `$VERIFY_ERROR` or `VERIFY_ERROR=1` in backquotes.
- The status that `RC=$?` saves must keep its value until something reads it. Do not save it in the captured variable.
- In a loop, read a saved value in the same turn. A read after the loop counts only for `|| RC=$?` or `|| FLAG=1`, when
  nothing in the loop sets the variable back.
- A status that a `( )` or `$( )` child shell saves does not count.
- A captured `2>&1` message, or a `2>file` message, must be printed where a failed call still arrives.
- With a saved status, print that message before a statement can leave the block. Or print it in the failure branch of
  that statement. The print stands in the same `if` or loop body as the call.
- Write a test of that saved status as `[ "$RC" -ne 0 ]` or `[ "$RC" -eq 0 ]`. Set `RC=0` first when the variable can be empty.
- A function call can end with `&` only in one form. The next statement keeps `$!`, for example `PIDS="$PIDS $!"`.
  Later, `wait "$PID" || RC=$?` waits for that id, or for each id of the list in a `for` loop. Then
  `[ "$RC" -eq 0 ] || exit "$RC"` reads the status.
- A list of jobs keeps its old value: `PIDS="$PIDS $!"`. Use `PID=$!` only outside a loop, with no other write of `PID`.
- A call of `f() ( … )`, or of a function with a child shell inside, needs its own accepted form.
- Do not write `$((gsd_run`. Put a space between the two parentheses.
- The next statement can read the status only with `RC=$?`. `if [ $? … ]` and `set -e` do not count.
- The condition of an `if` is the call alone, or `! call`, with no `elif`. One more shape is accepted:
  `[ … ] && ! call`, also in an `elif` chain, because a failed call there always takes that branch.
- The failure branch of an `if` ends with a number from 1 to 255, or prints a warning to stderr or to the user.
  It can give a variable an empty value or a value that names the failure. It does not use `$?`.
- When the `if` captures the output, the branch must do more than print. In a loop, it can print a line and use `continue`.
- A branch can end with `false` when the `if` is the last command of the block.

- Do not send the error text to `/dev/null`. The message tells the user what to repair.
- Do not put a normal answer in the place of a failed call, as `|| echo "true"` does.
- A block can continue with a value that names the failure, for example `|| STATE=unknown`. The text
  after the block must then treat that value differently from each normal answer.
- A pipe, `local X=$(…)` and `[ "$(…)" ]` lose the status. Give the call an assignment of its own.
- In a function that runs inside `$( )`, `exit` ends only the subshell. The outer assignment also
  needs `|| exit`.
- `--pick` takes no default. When a field can be absent, use a call that answers the absence with
  status 0, for example `init.phase-op --pick phase_name`.

### How to fix a `lint-shipped-contract` finding

`node scripts/lint-shipped-contract.cjs` (part of `npm run lint:ci`) reads every `.md` under
`gsd-core/workflows/`, `gsd-core/references/`, `agents/`, `commands/` and `skills/`. Each finding is
printed as `file:line: rule reason: detail`.

**R1 to R3b, `gsd-tools` calls in shell fences.** Each call is compared with
[`docs/CLI-SURFACE-MANIFEST.json`](docs/CLI-SURFACE-MANIFEST.json), which is generated from
`src/cli-surface.cts`, and its words are given to the parser that `gsd-tools` itself uses. A quoted word is
one word. An unquoted variable counts as each value the file assigns to it, split into words as bash
does; zsh passes it as one word, and that call is not judged. An unquoted word whose value the lint
cannot read may pass any number of words, so such a call is judged for its flags only. The verb name
after `gsd_run query` is judged in every fence and code span, comments and strings included; in plain
prose only a name with a dot is judged.

| Reason | Fix |
|---|---|
| `unknown_verb` | Use a verb the manifest lists. |
| `wrong_launcher` | Call the verb through the launcher that the message names. A verb that may never write a target needs `gsd_exec`. |
| `unknown_flag` | Use a flag of that verb, or declare it ([how to](docs/how-to/declare-a-gsd-tools-flag.md)). A flag the verb does not declare is reported also where the CLI ignores it. Before the verb only the global flags exist. Write `--flag value` where the verb does not take `--flag=value`. |
| `surplus_word` | Remove the word: the verb takes no further one. An optional argument goes into the sentence beside the fence, not in `[…]` into the command. |
| `refused_call` | Pass a flag once that the verb takes once. |
| `missing_required_input` | Pass the flag, its value or the positional words the message names. |
| `missing_workstream_forward` | The file holds a workstream and the verb depends on it: pass it as shown below. |
| `unbound_workstream_forward` | The fence expands `GSD_WS`, or another name it does not take from it, without the variable being set: add the guard below before the first use, or set it from a value at the top level of this block (for a condition: `GSD_WS="${N:+--ws $N}"`). `GSD_WS=""`, `GSD_WS="${GSD_WS:-}"` and `${GSD_WS:=}` set nothing, and the last assignment before the call decides. |
| `unstripped_workstream_forward` | `GSD_WS` holds `--ws <name>`, and the form passes all of it as the name, so the call always fails: strip it as shown below. |
| `unsplit_workstream_forward` | zsh passes `${GSD_WS:+$GSD_WS}`, `$GSD_WS`, `"${GSD_WS}"` and `${GSD_WS:+--ws $GSD_WS}` as one word: use the form below. |
| `workstream_sentence_missing` | The file guards `GSD_WS` without saying what to put in it: add the sentence below. |
| `placeholder_in_call` | `{GSD_WS}` fills a prompt, not a shell line, as an argument or as the value of `GSD_WS` in a shell fence. |

A call passes the workstream as `${GSD_WS:+--ws=${GSD_WS##* }}` (or with `##*[[:space:]]`). A literal `--ws <name>`
is allowed too.

A fence that expands `GSD_WS` sets it from a value, or starts with the guard:

```bash
: "${GSD_WS?}"
```

A test for unset that exits (`[[ -z "${GSD_WS+x}" ]]` then `exit`) counts as the guard. It has to run in the
block's own shell: at the top level, not in `$( )`, a pipe, a subshell, a function or a condition, not behind `!`,
not in single quotes, not after `GSD_WS="${GSD_WS:-}"`, and before the calls on its line.

A file with a guard holds this sentence, word for word:

> Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

It counts as a sentence of its own in prose: in a paragraph, a list item or a quote, at its start or after a
sentence that ends with `.`, `!` or `?`. It does not count in the frontmatter, in a fence, in indented code, in an
HTML comment or inside a longer sentence.

Another variable counts when the fence assigns it from a value that starts with a `GSD_WS` expansion, with `GSD_WS`
set or guarded there, or when it is passed in a form that is loud when empty (`--ws "$X"`, `--ws=$X`).

A verb built at run time is not judged, a call that passes `"$@"` or `$ARGUMENTS` is not judged for
missing inputs (a flag variable such as `$WAVE_PARAM` hides only its flags), and untagged fences are not read.

**Call-site flags.** The flags of `check predicate` that the manifest marks as call-site flags
(`--phase-dir`, `--phase-number`, `--phase-req-ids`) take the quoted variable named like the flag
(`--phase-dir "${PHASE_DIR}"`), a `{…}` or `<…>` placeholder, or one command substitution, and nothing else;
outside shell fences also an ellipsis. A verb with such flags is judged wherever a text writes it with a flag,
also in prose and in other fences; a bare mention of the verb is not.

**Commands in inline code.** A `gsd_run` command in inline code that has an argument is judged like one in a
fence: by R1 to R3b, and by R4 for the variables it reads. A verb written without arguments is only a mention
and is not judged. An ellipsis (`...` or `…`) that stands alone leaves words out, so the command is judged by
R3b only; an ellipsis as the value of a flag (`--flag ...`) leaves out only that value. A command in inline code that expands `GSD_WS`
runs in a shell of its own, so it starts with the guard as well (`` `: "${GSD_WS?}"; gsd_run …` ``), or it is
`unbound_workstream_forward`. In a file that holds a workstream, a command in it that calls a verb that depends
on the workstream passes it, or it is `missing_workstream_forward` (a bad form is reported as in a fence).

**R4, `noncanonical_binding`:** every assignment of `PHASE_ARG` that the shell reader finds stands on a line
that is one of the shared derivation forms in `CANONICAL_FORMS` (an assignment written before a command
counts too), or is `QUOTE_FORM` (the quote-strip line,
which gives no value by itself), both in `scripts/lib/shipped-bindings.cjs`. Copy the form that matches how
the command receives the phase. Indentation and runs of blanks may differ.

**R4, `unassigned_variable`:** a shell fence (`bash`, `sh`, `shell`, `zsh`) reads a variable that
nothing in the file gives a value. The shell expands it to the empty string and the command runs on
with it. Give it a value earlier in the same file, in one of these ways:

| Form | Example | Note |
|---|---|---|
| Assignment in a fence | `PLAN_ID=…`, `for f in …`, `read -r X`, `printf -v X …`, `${X:=…}` | None of these counts: an assignment inside `bash -c '…'`, the prefix of a command (`X=1 cmd`), `export X` or `readonly X` without a value. |
| Key list | ``Parse from init JSON: `phase_dir`, `phase_number` as `PHASE_NUMBER`.`` | The line begins with `Parse`, `Extract` or `Use values from init:`. The list is its first sentence. Names are case-sensitive. |
| Instruction | ``Set `PHASE` to the phase number.`` | Also `Bind` and `Store … as`, and an arrow followed by `` `NAME=…` `` or `` store as `NAME` ``. Outside fences only. Not after "Never" or "Do not". A backticked `NAME=value` alone binds nothing. |
| From the caller (part files) | ``From the caller: `ITEM_COUNT`.`` | Every file that loads the part must give the value before the load. A part nothing loads cannot use this form. |

A load is an `@` include, or the verb `read`, `load`, `follow`, `execute` or `run` directly before the
path, on one line or wrapped over the lines of a paragraph. Only these may stand between them: "and",
"then" or "+" with a second verb, "the", "installed", "Part N of", `the "…" section of` and the
opening of `Read(`. "See `…`" or "read by the step of `…`" loads nothing.

Fences can run in separate shells, so prose that sets a value also tells the reader to write it into
each block that reads it.

A read with its own fallback (`${X:-…}`, `${X:?…}`, `${X:+…}` and the colon-less forms) is not a
finding. `[ -n "$X" ]` is not a fallback. Two tables in `scripts/lib/shipped-bindings.cjs` list
variables that need no binding; there is no allowlist, and a value GSD computes belongs in neither.

- `AMBIENT`: always has a value (the shell's own, `HOME`, `PATH`, `PWD`; `PROGRAMFILES` on the Windows
  path that reads it). `ARGUMENTS` also needs no binding.
- `OPTIONAL`: may be unset (configuration directory overrides such as `CODEX_HOME`, `TMPDIR`, the
  agent runtime markers). Read it in `[ -n … ]`, `[ -z … ]` or `[[ … ]]`, and freely after such a
  test of the same name in the same fence. Any other unguarded read is a finding.

`PHASE_ARG` is the exception: `${PHASE_ARG:-}` is a finding when nothing sets it, because an empty phase
reads like a missing one.

A script for a child shell (`-c` in any quoting, a heredoc or a here-string) runs in a shell of its own. A
name it reads must be set in that script, exported before (`export`, `declare -x`, `set -a`; `export -n` and
`declare +x` take an export back, `unset` does not), or passed in front of the
command (`X="$X" bash -c '…'`). `PHASE_ARG` goes to a child shell by `export PHASE_ARG`: a prefix is an
assignment of it, and no canonical form. The scripts of `eval` and `trap` read the block's own variables.

What the rule cannot see: a name used without `$` in arithmetic (`(( N + 1 ))`), and whether an
assignment runs (one inside `if` or after `&&` counts). It does not read untagged fences, and it cannot
tell whether the reader carried a value from one block to the next. It also does not read:

- a child's `\$X` when the same script also expands `$X` outside;
- the words of `eval` or `trap` that hold a `$(…)`;
- a heredoc or here-string written before the shell's name (`<<E bash`);
- a script that reaches a shell through a pipe or `source <(…)`;
- where a `set -a` or an `unset` runs: a `set -a` in a subshell, function or `if` counts, and no `unset`
  ends an export;
- an assignment of `PHASE_ARG` in the script of a `trap`.

The presence check of the predicate gates (`predicate-gate-dispatch-4483`) sees the text of a call, so one
inside `echo` or `if false` counts.

**R7, commands in shell fences** (`bash`, `sh`, `shell`, `zsh`). `grep -P` and `timeout <duration>` are
also reported in the rest of the text: in prose, inline code, comments, heredocs and other fences. There
they are found where a command can start (the start of a line or of inline code, after a separator or an
opening keyword), not in the middle of a sentence. In a shell fence a `grep` the shell reader parsed is
judged by the reader; the text pattern covers what it does not read.

| Reason | Fix |
|---|---|
| `disallowed_command` | Use a shell builtin, a function defined in a fence of the same file, or a command in the table. `find`, `timeout` and `gtimeout` are refused; see below. |
| `disallowed_flag` | Drop the flag the message names. `grep -P` has no engine on macOS; use `grep -E` or `sed -E`. |
| `not_shell` | The line is a tool call such as `Agent(…)` or `Glob(…)`. Move it to a ` ```text ` fence and keep the condition under which it runs readable. |
| `unparsed_shell` | Close the fence, quote or substitution. A fence that itself holds a fence needs four backticks on the outer one. |
| `untracked_ignore` | Name an issue or URL in the `gsd-scan-ignore` marker, or remove the marker. |
| `unguarded_setopt` | `shopt …; setopt …`, on one line or two, ends a `set -e` bash shell: write `shopt … \|\| setopt …`. |

**Instead of `find`:**

- For a known shallow directory, such as under `.planning/`, use a glob loop that works in bash and
  zsh, with or without `set -e`: `shopt -s nullglob 2>/dev/null || setopt NULL_GLOB`, then
  `for f in dir/*.md; do [ -e "$f" ] || continue; …; done`.
- For files anywhere in the user's project, use
  `git -c core.quotePath=false grep --no-color --no-index --exclude-standard -l -e '' -- '<pathspec>' 2>/dev/null`.
  It works inside and outside a repository, enters nested repositories, and lists neither deleted
  files nor symlinks. Its two limits: it lists no empty file, and with `--exclude-standard` it leaves
  out a tracked file that matches an ignore rule. It exits 1 when nothing matches. When the step
  needs ignored files, drop `--exclude-standard` and add `':(exclude,glob)**/node_modules/**'`.
  Names have no `./` prefix; add one (`sed 's|^|./|'`) where they become arguments.
- For a test on a file's age, read the time with `node`.

A refused command or flag is also reported when the command is named by a literal path
(`/usr/bin/find`), in a literal `eval` string, in a heredoc fed to a shell, and in a
fence with no language. A command the table has no row for is not reported there. An untagged fence
which does not parse as a whole, because of an unbalanced quote (`echo don't`) or pseudo code
(`Agent(y)`), is read line by line: only lines that parse are checked, `find` counts only with a path
or an option among its arguments, and `timeout` only with a duration, a variable or an option first.
A bare name (`find src`) is not seen in such a fence, because it reads like prose. This rule cannot
tell prose such as `timeout 5 minutes is too short` or `find the file in ./src` from
a command; put such prose outside the fence. The reader does not follow a command name built at run
time, and it does not read a script piped into a shell (`echo '…' | sh`).

**To add a command to the table**, add a row to `EXTERNAL` in `scripts/lib/shipped-shell-table.cjs`
in the same PR as the first shipped call of it; a test fails on an unused row. Add it only if it is
present on Linux, macOS and Git Bash, or the step probes for it first.

**R8, the `<arguments>` block** (commands and skills that take arguments): put
`<arguments>$ARGUMENTS</arguments>` first after the frontmatter, then a blank line and the data note
(copy it from an existing command). Write `$ARGUMENTS` nowhere else; refer to the `<arguments>` block
instead. A template that takes no arguments carries no block.

**R9, `unreachable_workflow`:** reference the workflow from a command, agent or skill, directly or
through a workflow one of them reaches, or delete it.

**R5 and R6, `@` pointers and named files.** These are judged on the installed trees by
`npm run lint:installs`, not by this script. A pointer that names no installed file is a `dangling_ref`, for
example `@…/references/tdd.md/extra` or a directory. Write the file's exact path and put nothing after it.

- In an `<execution_context>` block every line that starts with `@` is a pointer. It runs to the next
  blank, less closing punctuation, and names a file inside the install: a path outside it, `{name}`, `*`,
  `$X` and `.planning/` are findings. The opening tag starts its line, with only comments and the first
  pointer after it; a closing tag closes the block whatever follows it.
- Elsewhere a pointer also ends at a quote, a backtick or a square bracket, and is whole there. One that
  `(`, `)`, `|`, `,`, `;` or a backslash ends and that goes on right after it (`tdd.md,nope`, `tdd.md)x`,
  `tdd.md(x)`) is not whole.
  `@a.md, then`, `(@a.md)` and `@a.md,@b.md` are fine.
- A file that the text itself writes is no finding: by a redirect, or as in "write it to
  continuation-prompt.md" and "Save the prompt in foo-prompt.md", verb and name on one line. After `as` or
  `in` the name has to end its clause: in "write it as `x.md` shows" the file is a model the text reads. A verb
  directly after "never", "not", `don't` or "cannot" writes nothing, and a pointer of an execution context is
  judged anyway.

The only exemption is `# gsd-scan-ignore: #NNN` (a number from 1 up, or a URL with a host) on the
finding's own line, for a deliberate counter-example. A marker without that reference is a finding on
any markdown line.

### A conflicted PR runs no CI

Every `pull_request` compute lane waits on one shared gate, `PR mergeability`.
If GitHub reports your PR as having a merge conflict, **nothing runs** — no test
matrix, no install smoke, no mutation shards, no docs or changeset lint — until
you resolve it. The check annotates the base branch and the fix:

```bash
git fetch origin && git rebase origin/next && git push --force-with-lease
```

The gate fails **open**: if GitHub cannot tell us whether the PR is mergeable,
the pipeline runs exactly as it did before, and the per-job
`scripts/ci-rebase-check.cjs` still catches the conflict. Full reference,
including which lanes are deliberately *not* gated, is in
[docs/TESTING-SUITES.md → The mergeability preflight](docs/TESTING-SUITES.md#the-mergeability-preflight).

### A PR cannot merge onto a red base branch

The `Base branch health` required check queries GitHub for the base branch's
own last push-triggered Tests run and blocks your merge if that run is red —
independent of whether your own PR's changes pass. This needs no
branch-protection reconfiguration: it rides the existing "Required tests"
check, the same status GitHub already requires before merge.

If your PR is itself the fix-forward and you need to land it while the base
branch is still red, a maintainer applies the `fix-next` label to your PR to
explicitly bypass this one check, then enqueues it through the merge queue
(direct merges are blocked by the queue ruleset; `--admin` does not get past
it). The queue run cannot see event labels, so it reads them back from the
API and honours the label only when all of these hold: the queue branch names
the PR, the merge group holds that PR alone, the PR carries the label, and
whoever applied the label has write or admin permission. A PR author cannot
self-apply it to bypass the gate. If other entries are queued ahead of the
fix, the group is larger than one commit and the bypass is refused; dequeue
the others first. Remove the label once the fix has merged.

Adding or removing `fix-next` re-runs only `Base branch health` (and the
dependent `Required tests`) through the `fix-next re-run` workflow, which reads
the label from the API; no other label change starts a Tests run. If the PR's
latest Tests run was cancelled or its head has moved, the workflow skips and the
newer run reads the label itself.

A push run that is still in flight, including a re-run of a failed run, never
counts as healthy: a re-run whose previous attempt failed is red, otherwise the
newest finished run decides. Re-running a red `next` run therefore does not
open the gate for other PRs; fix the cause (never re-run to green). Full
runbook: [docs/research/merge-queue-red-next-recovery.md](docs/research/merge-queue-red-next-recovery.md).
Decision logic is in `scripts/ci-next-health.cjs`.

### CI Test Quality Checks

The following checks run on every PR in addition to the test suite:

| Job | What it checks | How to pass |
|-----|----------------|-------------|
| `Lint — ESLint` | No source-grep tests (see above), via the `local/no-source-grep` rule | Replace with `runGsdTools()` behavioral tests, or add `// allow-test-rule: <reason>` |
| `Lint — cross-platform portability` | Windows-portability defects in tests, via `local/no-path-literal-in-assert` (more rules land per [ADR-1703](docs/adr/1703-portability-enforcement-architecture.md)) — e.g. a path-returning call asserted against a hardcoded `/`-literal | Normalize the actual: `String(pathFn(...)).replace(/\\/g, '/')`, or structure platform-specific code behind a `process.platform !== 'win32'` guard. **No `eslint-disable`** — see [cross-platform-portability-rules.md](docs/contributing/cross-platform-portability-rules.md) |
| `lint-docs-guard-registration.cjs` (via `npm run lint:ci`) | A test that reads shipped `docs/` content must be registered so it runs on the PR that changes those docs — otherwise it can only fail after merge | Register it in `scripts/docs-guard-registry.cjs`, mapping the test to the docs paths it reads, or mark it `// docs-guard-exempt: <reason>` and list it in `scripts/lint-docs-guard-registration.exempt-baseline.cjs` — see [docs-guard-registration.md](docs/contributing/docs-guard-registration.md) |
| `lint-response-language-coverage.cjs` (via `npm run lint:ci`) | Every workflow file instructs the model to honour `response_language` in user-facing prose, and the directive names inter-tool narration rather than questions alone — a directive that omits the narration class leaves running commentary in English beside translated answers (#2529) | Give the file one of the four coverage forms: the eager `@`-reference, its own inline directive, the pinned line, or proven inheritance from the parent that dispatches it — see [response-language-coverage.md](docs/contributing/response-language-coverage.md) |

Run locally before pushing: `npm run lint` (or `npx eslint .`)

### Architecture-Aware Testing Requirements

When work touches architecture, routing, policy, registry assembly, or command semantics:
- Write tests against module **interfaces** and seam behavior, not implementation trivia.
- Prefer invariant/contract tests that protect ADR-backed behavior and `CONTEXT.md` terminology.
- Ensure tests validate canonical behavior through the defined seam (for example: structured result contracts, canonical command metadata, and adapter parity), not source-text coupling.
- If ADRs define expected behavior, tests should assert those expectations directly.

### Test Requirements by Contribution Type

The required tests differ depending on what you are contributing:

**Bug Fix:** A regression test is required. Write the test first — it must demonstrate the original failure before your fix is applied, then pass after the fix. A PR that fixes a bug without a regression test will be asked to add one. If the bug involves CLI input, parsers, filesystem writes, security/prompt surfaces, generated files, or SDK/runtime parity, the regression test must use the relevant QA matrix above and include negative proof that the bad behavior no longer happens. "Tests pass" does not prove correctness; it proves the bug isn't present in the tests that exist.

**Enhancement:** Tests covering the enhanced behavior are required. Update any existing tests that test the area you changed. If the enhancement expands accepted input, changes command routing, broadens parser behavior, changes generated output, or touches installer/write paths, add the relevant adversarial cases from the QA matrix above. Do not leave tests that pass but no longer accurately describe the behavior.

**Feature:** Tests are required for the primary success path and enough failure scenarios to cover the relevant QA matrix above. At minimum, every feature must cover one failure scenario; features that expose CLI input, parse user files, write files, generate artifacts, call subprocesses, or build prompts must cover the relevant negative/hostile cases. Leaving gaps in test coverage for a new feature is a rejection reason.

**Behavior Change:** If your change modifies existing behavior, the existing tests covering that behavior must be updated or replaced. For high-risk surfaces, update the adversarial tests as well as the happy path. Leaving passing-but-incorrect tests in the suite is not acceptable — a test that passes but asserts the old (now wrong) behavior makes the suite less useful than no test at all.

### Reviewer Standards

Reviewers do not rely solely on CI to verify correctness. Before approving a PR, reviewers:

- Build locally (`npm run build` if applicable)
- Run the full test suite locally (`npm test`)
- Confirm regression tests exist for bug fixes and that they would fail without the fix
- Validate that the implementation matches what the linked issue described — green CI on the wrong implementation is not an approval signal

**"Tests pass in CI" is not sufficient for merge.** The implementation must correctly solve the problem described in the linked issue.

## Code Review Lessons

### Input validation: check shape, not just type

Defensive normalization at trust boundaries must validate both the value's type and its semantic shape. A `typeof === 'string'` check is necessary but insufficient when the field's contract requires a specific format (UUID v4, semver, file path, etc.). See [ADR 227](docs/adr/227-input-validation-shape-not-just-type.md) for the architectural standard and concrete cases.

## Code Style

- **CommonJS** (`.cjs`) — the project uses `require()`, not ESM `import`
- **No external dependencies in core** — `gsd-tools.cjs` and all lib files use only Node.js built-ins
- **Conventional commits** — `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `ci:`. The full grammar is `<type>(<scope>): <subject>` (enforced by `hooks/gsd-validate-commit.sh`; subject ≤72 chars, lowercase, imperative mood, no trailing period). When the work resolves a tracked issue, put the issue number in the scope: `fix(#1520): randomize mktemp temp paths on BSD/macOS`. The same convention applies to PR titles — release notes are grouped by the title's type prefix (`feat` → Feature, `fix` → Fix, non-user-facing types omitted, everything else → Enhancement).

## File Structure

```
bin/install.js          — Installer (multi-runtime)
gsd-core/
  bin/lib/              — Core library modules (.cjs)
  workflows/            — Workflow definitions (.md)
                          Large workflows split per progressive-disclosure
                          pattern: workflows/<name>/modes/*.md +
                          workflows/<name>/templates/*. Parent dispatches
                          to mode files. See workflows/discuss-phase/ as
                          the canonical example (the discuss-phase/modes split, #717). New modes for
                          discuss-phase land in
                          workflows/discuss-phase/modes/<mode>.md.
                          Per-file growth is caught by the differential
                          attribution check (tests/emitted-attribution.test.cjs,
                          ADR-2719) — it reports the exact byte delta and
                          requires an Emitted-Drift-Ack-Growth commit trailer
                          (ADR-3942), no committed snapshot to regenerate. Loose tier
                          hard caps remain in tests/workflow-size-budget.test.cjs.
                          The same applies to agent files (agents/gsd-*.md,
                          tests/agent-size-budget.test.cjs). Full how-to +
                          reference in docs/TESTING-SUITES.md (Workflow &
                          agent size budget); see issue #1074.
  references/           — Reference documentation (.md)
  templates/            — File templates
agents/                 — Agent definitions (.md) — CANONICAL SOURCE
commands/gsd/           — Slash command definitions (.md)
tests/                  — Test files (.test.cjs)
  helpers.cjs           — Shared test utilities
docs/                   — User-facing documentation
```

### Source of truth for agents

Only `agents/` at the repo root is tracked by git. The following directories may exist on a developer machine with GSD installed and **must not be edited** — they are install-sync outputs and will be overwritten:

| Path | Gitignored | What it is |
|------|-----------|------------|
| `.claude/agents/` | Yes (`.gitignore:9`) | Local Claude Code runtime sync |
| `.cursor/agents/` | Yes (`.gitignore:12`) | Local Cursor IDE bundle |
| `.github/agents/gsd-*` | Yes (`.gitignore:37`) | Local CI-surface bundle |

If you find that `.claude/agents/` has drifted from `agents/` (e.g., after a branch change), re-run `bin/install.js` to re-sync from the canonical source. Always edit `agents/` — never the derivative directories.

## Security

- **Path validation** — use `validatePath()` from `security.cjs` for any user-provided paths
- **No shell injection** — use `execFileSync` (array args) over `execSync` (string interpolation)
- **No `${{ }}` in GitHub Actions `run:` blocks** — bind to `env:` mappings first
