# ADR-7241: Phase resolution — one owner turns a phase reference into one phase, for every caller

- **Status:** Accepted — ratified 2026-12-23 (originally Proposed 2026-12-16)
- **Date:** 2026-12-16
- **Issue:** [#7241](https://github.com/open-gsd/gsd-core/issues/7241)
- **Supersedes:** nothing.
- **Relationship to prior work:** [ADR-2121](2121-phase-identifier-parsing-consolidation.md) gave phase-identifier **syntax** one owner (`src/phase-id.cts`). [ADR-3180](3180-planning-semantic-model-single-owner.md) gave the planning model's **derivations** one owner each, and made `listMilestonePhaseDirs` (`src/phase-locator.cts`) the owner of milestone-scoped **enumeration** (§7.3). This ADR applies the same single-owner rule to **resolution**: which one directory, and which facts, a single phase reference names. It absorbs [#6978](https://github.com/open-gsd/gsd-core/issues/6978) (`find-phase --milestone`) with the same CLI contract.
- **Owner rulings (2026-12-16):**
  - The owner is `src/phase-locator.cts`; no new module.
  - Several archive matches with no milestone named: refuse with the candidates, never pick one.
  - The #2056 foreign-prefix guard applies to every caller, `query find-phase` included.
  - Existing JSON keys keep their names and meanings; new keys are additive.
  - The ROADMAP fallback moves into the owner.
  - The milestone parameter ships in the owner and as `find-phase --milestone`.
  - Init verbs refuse several active matches, as `find-phase` does.
  - Workstream archives (`milestones/ws-*/phases/`) are searched for every caller.
  - Active wins over archives.
  - A named milestone is an exact scope with no fallback.
  - A drift lint enforces the owner at a zero baseline.
  - All callers of `findPhaseInternal` take the new rules.
  - Delivery: this ADR, then three PRs. Open PR #7204 (#6978) lands on its own; PR 2 moves its logic behind the owner.
  - The domain term is recorded in `CONTEXT.md`.

Symbol names are the durable anchors. Line references are as of `next` @ `c697cb5f3` and will drift.

## Context

Two resolvers answer "which phase does this reference name", and they disagree.

| | `findPhaseInternal` (`src/phase-locator.cts:669`) | `cmdFindPhase` (`src/phase.cts:616`) |
|---|---|---|
| Used by | 7 `init` phase verbs; 17 other callers (`commit`, `scaffold`, `phase complete`, `phase uat-passed`, `phase list-plans`, roadmap plan-progress writers, `state` first-plan selection, `verify` phase completeness, `template fill`, `gate-phase-context`, `gate-api-coverage-verify-pre`, `refactor-trigger`) | `query find-phase`, run by 11 workflow and reference files |
| Archive order for a reused number | newest first (`listArchiveVersionDirs`, `compareArchiveVersionDesc`) | oldest first (`localeCompare` numeric ascending) |
| Workstream archives `milestones/ws-*/phases/` (#3804) | searched | not searched (`/^v\d+.*-phases$/`) |
| Foreign-prefix guard (#2056) | only through `init.cts`'s `guardedFindPhase` / `guardedGetRoadmapPhase` | none |
| ROADMAP fallback, display name, slug | `init.cts` private helpers: `applyRoadmapFallback`, `resolvePhaseDisplayName`, `slugifyPhaseName`, plus a separate copy in `cmdInitPhaseOp` | none |
| Milestone scope | none | none (#6978) |

Tests pin both orders: `tests/phase-locator.test.cjs` (two archives hold `03`; newest wins) and `tests/milestone-archive.test.cjs` (two archives hold `64`; oldest wins).

The rules that make an answer correct live in `init.cts`, a consumer, so they reach only some callers:

- `init.cts`'s own #4854 note records that #3171's display-name fix reached `init execute-phase` and not the five sibling verbs.
- `find-phase` lacks the foreign-prefix guard that `init` applies to the same input.
- After `--reset-phase-numbers`, `find-phase 01` and `init plan-phase 01` can name different archives, and `phase complete 01` silently acts on the newest one.
- Workflows compensate in shell. `/gsd-audit-milestone` step 2 re-derives milestone scoping and stops with exits 3, 4 and 5 ("find-phase cannot scope by version"). `/gsd-undo` documents that `find-phase` searches only one of the two archive layouts. Three recent fixes (#6812, #6813, #6814) changed only workflow Markdown and its process tests.

## Decision

### 1. One owner

`src/phase-locator.cts` owns **phase resolution**: given a phase reference, an optional milestone, and the project context, it returns one **phase resolution record**. The record holds:

- the matched directory and whether it is active or archived (and which archive);
- the ROADMAP entry for the phase, when the current ROADMAP has one;
- the foreign-prefix verdict;
- the display name (ROADMAP name, else the disk-derived name) and the disk-derived name;
- the slug;
- when no single directory can be named, the reason (absent, ambiguous, foreign prefix) and, for ambiguity, the candidate directories.

`findPhaseInternal`'s callers, the `init` phase verbs and `cmdFindPhase` all project their existing outputs from this record. `init.cts` loses `guardedFindPhase`, `guardedGetRoadmapPhase`, `applyRoadmapFallback`, `resolvePhaseDisplayName` and the `cmdInitPhaseOp` fallback copy. `cmdFindPhase` loses its own archive walk.

### 2. Resolution rules (every caller)

1. **Active wins.** Archives are consulted only when the active `phases/` directory has no match.
2. **Ambiguity is refused, never guessed.** Several matches in the active directory, or matches in more than one archive, name no directory; the record carries the candidates. `find-phase` and the `init` verbs report them as `ambiguous_matches` (additive for the verbs that lack it today). Other callers take their existing not-found path.
3. **Foreign-prefix guard.** A prefixed reference whose code is not the configured `project_code` must match exactly (`isForeignPrefixedPhaseQuery`, `src/phase-id.cts`), as #2056 requires.
4. **Both archive layouts.** Unscoped lookups search flat `milestones/vX.Y-phases/` and workstream `milestones/ws-*/phases/` archives, in the current workspace scope (#2855).
5. **ROADMAP fallback.** A phase the current ROADMAP lists but no directory holds gets the synthetic not-yet-created record `init` builds today. An archived match that the current ROADMAP also lists is treated as not yet created, whether one archive or several match: rule 2's archive ambiguity applies only to a phase the current ROADMAP does not list. Rule 5 governs the record the `init` phase verbs read. `findPhaseInternal`'s directory projection resolves under rules 1–4 only, so its callers keep an archived directory the ROADMAP lists (#4801).
6. **A named milestone is an exact scope.** For the current milestone: the active directory, the current ROADMAP window, then its own `milestones/vX-phases/` when part of it is already archived (#6978). For any other milestone: only `milestones/vX-phases/`. There is no fallback to other archives. Workstream archives carry no version and never match a named milestone.

### 3. Output contract

Every existing JSON key of `find-phase` and of the `init` phase verbs keeps its name and meaning. In particular `find-phase`'s `phase_name` stays disk-derived, and `found` still means "a directory exists". Values change only where §2 rules 1–4 differ from today. New keys are additive.

### 4. Milestone on the CLI

`query find-phase <N> --milestone <version>` (`1.0` or `v1.0`) passes the milestone to the owner. This is #6978's contract. If PR #7204 lands first, PR 2 keeps its flag, docs and tests and moves its scope logic behind the owner.

### 5. Enforcement

A drift lint, in the style of `scripts/lint-phase-id-drift.cjs` (ADR-2121), fails when code outside `src/phase-locator.cts` lists `phases/` or `milestones/*-phases` to resolve a single phase. Its baseline is zero. Enumeration (`listMilestonePhaseDirs`, ADR-3180 §7.3) and sweeps that must see every directory (`phases clear`, milestone archival) are out of its scope. When PR 1 lands, `CONTEXT.md` gains a `SEAM.phase-resolution.owns` / `.enforced-by` claim (ADR-3626) pointing at the owner's tests.

Nine functions still resolved a phase from their own directory listing after PR 2. Each searches a set of directories that it chooses itself, and they differ in which of several matches they take, so they do not use `resolvePhase`. PR 3 gives the owner three lookups for them (`lookupPhaseInDir`, `lookupPhaseInMilestone`, `selectPhaseTarget`), and each function keeps its previous result. (Since #7460 the second is `lookupPhasesInMilestone`: it returns every match, so that `state advance-plan` can refuse two folders for one phase.) No single-phase lookup is exempt from the lint. Functions that pair every declared phase with its directory, test each directory in a sweep, or pick a phase by its status are exempt by name and kind with a reason, and an unused exemption fails. The lint reads syntax, so its header lists the shapes it cannot see, such as a listing passed to another function.

## Consequences

- One rule set and one place to fix it: a reference resolves to the same directory whichever command asks.
- A phase number reused across milestones is refused instead of resolved to a guessed archive; callers that know their milestone pass it.
- `/gsd-audit-milestone` drops its exits 3/4/5, and `/gsd-undo`'s note about the two archive layouts no longer holds.
- Resolution tests move from each caller's payload to the owner's interface: active wins, ambiguity, prefix guard, both archive layouts, ROADMAP fallback and milestone scope, with a `fast-check` property over generated directory sets.
- Values change for users in four cases, each a defect today: duplicate numbers across archives (both resolvers), `ws-*`-only phases (`find-phase` now finds them), foreign-prefixed references (`find-phase` now refuses), and several active matches (`init` verbs other than `phase-op` now refuse).
- Tests pinned to the old behaviour are corrected in their own commits: `tests/phase-locator.test.cjs` (newest archive wins), `tests/milestone-archive.test.cjs` (oldest archive wins), `tests/workflow-audit-milestone-status.process.test.cjs` (exit 4/5 path), `tests/undo-commit-selection-4465.test.cjs` (`find-phase` ignores `ws-*`).

## Delivery

| Step | Content |
|---|---|
| ADR | This document; `CONTEXT.md` term facts. Doc-only. |
| PR 1 | The owner and record in `src/phase-locator.cts`; every `findPhaseInternal` caller and the `init` verbs move onto it; the `init.cts` helpers are deleted; `SEAM.phase-resolution` claim; the `tests/phase-locator.test.cjs` newest-archive-wins correction. |
| PR 2 | `cmdFindPhase` projects from the record, including `--milestone`; `/gsd-audit-milestone` and `/gsd-undo` updated; the `milestone-archive`, `audit-milestone` and `undo` stale tests corrected. |
| PR 3 | The nine remaining single-phase lookups move behind the owner; the drift lint at a zero baseline; this ADR ratified to `Accepted`. |

**Done when** (ratifies this ADR):
- [x] `findPhaseInternal`, `cmdFindPhase` and the `init` phase verbs return the same directory for the same reference, proven by a parity test.
- [x] Each §2 rule has a behaviour test through the owner's interface.
- [x] `find-phase --milestone` resolves all three #6978 cases.
- [x] `/gsd-audit-milestone` has no "cannot scope by version" stop.
- [x] The drift lint runs in `lint:ci` at a zero baseline.
- [x] `init.cts` no longer defines `guardedFindPhase`, `guardedGetRoadmapPhase`, `applyRoadmapFallback` or `resolvePhaseDisplayName`.

## Ratification (2026-12-23)

| Condition | Evidence |
|---|---|
| Same directory from every resolver | `tests/phase-resolution-parity.test.cjs`, "ADR-7241 command parity" |
| Each §2 rule tested through the owner | `tests/phase-locator.resolution.test.cjs`, whose suites name rules 1 to 6 |
| The #6978 cases | `tests/find-phase-milestone-scope.test.cjs` |
| No "cannot scope by version" stop | #7204 removed exits 4 and 5 from `/gsd-audit-milestone`. Exit 3 stays: it stops on a number that is ambiguous inside the audited milestone. |
| The drift lint | `scripts/lint-phase-resolution-drift.cjs` in `lint:ci`; `tests/lint-phase-resolution-drift.test.cjs` asserts that the repository has no violation |
| The `init.cts` helpers | None of the four is defined under `src/` |

## Alternatives considered

- **Point `cmdFindPhase` at `findPhaseInternal` as it is.** It flips `find-phase`'s archive winner to newest and leaves the prefix and ROADMAP rules in `init.cts`. The disagreement moves; it does not go away.
- **Export `init.cts`'s helpers.** Smallest diff, but resolution stays owned by a consumer, and the 17 non-init callers still bypass it.
- **Pick one archive order.** Newest-first or oldest-first both resolve the wrong milestone for some caller after `--reset-phase-numbers`. Refusing ambiguity, with `--milestone` to choose, is the only rule that is never silently wrong.
- **A new module beside the locator.** The locator already owns `findPhaseInternal` and `listMilestonePhaseDirs`; a second module would split one concept across two owners.
- **Keep #6978's flag in `cmdFindPhase` only.** That leaves the milestone rule unavailable to the `init` verbs and the other callers, which ADR-3180 forbids ("consumers do not re-derive").
