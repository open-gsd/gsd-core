# ADR-4030: Typed invocation context on `loop render-hooks`

- **Status:** Accepted — ratified 2026-11-20 (originally Proposed 2026-09-05); see "Ratification" below
- **Date:** 2026-09-05
- **Issue:** #4030
- **Amends:** [ADR-857](857-capability-system.md) — adds a typed `context` field to the `loop render-hooks` envelope that the Ratification section of that ADR names as shipped (the 12 Loop Extension Points' render-hook call sites).
- **Implementation:** Additive, optional field on the existing `loop render-hooks` CLI and JSON envelope ([ADR-857](857-capability-system.md)). No new command, dependency, or persisted state.

## Ratification (2026-11-20): Proposed → Accepted

The maintainer review of PR #5265 (2026-11-17, Nit 3) asked for the status to follow the shipped decision. This PR adds the mechanism, and the issue #4030 closes with it (`Closes #4030`).

**Evidence the decision shipped:**

- The resolver and the typed envelope: `resolvePhaseContext` and `PHASE_DROP` in `src/loop-resolver.cts`.
- The flag seam: `CLI_SURFACE['loop.render-hooks']` declares `phase` and `phase-dir` (`src/cli-surface.cts`).
- The dispatch contract: the phase-argument table in `gsd-core/references/loop-hook-dispatch.md`.
- The tests: `tests/loop-render-hooks.test.cjs` (`cmdLoopRenderHooks --phase (#4030)`) and `tests/render-hooks-phase-bind.process.test.cjs` (the shell side).

## Decision

`cmdLoopRenderHooks` (`src/loop-resolver.cts`) accepts two new optional flags, `--phase <token>` and
`--phase-dir` (a cross-check only; see below). `--phase` is supplied by the hook dispatch call sites of the plan,
discuss, execute, verify, secure, validate and autonomous workflows at these points
(`discuss:pre`, `discuss:post`, `plan:pre`, `plan:post`, `execute:pre`, `execute:wave:pre`,
`execute:wave:post`, `execute:post`, `verify:pre`, `verify:post`). `<token>` uses the same
bare-tolerant grammar every phase-scoped workflow already holds
(`phase_number` from its own `init.*` query — e.g. `"05"`), not the bracket
display form. Workstream scoping adds no resolver of its own: `gsd-tools.cjs`
already resolves `--ws`/`GSD_WORKSTREAM` generically for every command before
dispatch (`resolveActiveWorkstream` / `applyResolvedWorkstreamEnv`), but only when
it is told which workstream. Each
`render-hooks` call site that passes `--phase` now forwards `${GSD_WS:+--ws=${GSD_WS##* }}`, so phase
resolution and hook activation use the invoking workstream.

The resolver never treats a caller-supplied directory as a source of truth. It
resolves `phaseDir` itself by calling `resolvePhase(ctx, phase, …)`
(`src/phase-locator.cts`, [ADR-7241](7241-phase-resolution-owner.md)) with `config.project_code` and
`config.phase_naming` — the same resolution record `init.*` projects from — and surfaces both as an
additive `context: { phase, phaseDir }` field, where `phaseDir` is the
literal on-disk directory name the resolution matched
(`toPosixPath(path.join(relBase, match))`), never a caller-supplied string.
Because the result is drawn from a `readdirSync` listing filtered by
`matchPhaseDirs`, path traversal and absolute-path substitution are
structurally unreachable. A symlinked `.planning`, workstream or `phases`
parent is not: the resolver realpath-confines the directory under the planning
root (`ProjectContext.planningRoot`, [ADR-4908](4908-project-context.md), the realpath of `.planning`, so a
`.planning` symlinked to a store outside the checkout still resolves) and omits
`context` with a warning when a workstream, `phases` link or phase directory
leaves that root.
Going through `resolvePhase` also carries
its `isForeignPrefixedPhaseQuery` check (`src/phase-id.cts`, the #2056/#2105
guard): a `project_code`-scoped repo gets the identical #2237 foreign-prefix
protection `init.*` already has, rather than reopening it for this new call
site — confirmed with a hostile-token test (`tests/loop-render-hooks.test.cjs`).

`--phase-dir <dir>` is accepted alongside `--phase`, as the issue's spec asks,
but strictly as a **cross-check on the token's resolution** — never as an
independent path. The comparison is filesystem identity: `fs.statSync` on both
the supplied value and the locator's directory, equal `dev`+`ino` (where the
filesystem reports `ino` 0, as FAT32, exFAT and some SMB shares do, `realpath`
equality stands in). Any spelling of the same directory matches — relative,
absolute, `./`-prefixed, `..` segments, a symlinked spelling, or a different
case on a case-insensitive volume — except on an ino-0 filesystem, where only
the realpath route matches and case variants can differ. No per-platform case
folding is guessed. Sibling commands accept
absolute paths (`resolveContainedPath`, `src/gate-phase-context.cts`), so a caller
following that convention must not silently lose its context. The value emitted
is always the locator's, so this is a comparison convenience, not a second
path source. A stat failure is a mismatch. When it matches, the envelope is
unchanged; when it does not, `context` is omitted with a warning naming both.
`--phase-dir` alone is refused, since there is then no resolution to check it
against. Two consequences follow. An out-of-project value (`/etc`, `../..`)
cannot reach `context`: only the locator's value is emitted, and the realpath
confinement above covers the symlink case.
And a *wrong-phase* value — `--phase 05 --phase-dir .planning/phases/07-other`,
where both paths are inside the project and would survive any containment
check — is rejected too, which confinement alone could never do.

`resolvePhase` does not throw on a missing, ambiguous, or foreign-prefixed
phase — it returns a status (`ambiguous` carries `candidates`, `location`
`archived` marks an archived-milestone hit, and `roadmap_only`, `absent` and
`foreign_prefix` carry no directory). `cmdLoopRenderHooks` handles each: `context` is omitted and a
warning is appended to the envelope's existing `warnings` array, not thrown
or exited non-zero — `--phase` degrades to "no context", it does not fail
the render. Omitting `--phase` entirely preserves today's `{ point,
activeHooks, rendered, warnings? }` shape exactly. A dropped `--phase`, or a `--phase-dir` given
without `--phase`, adds the typed
`phaseDrop` field (`UNRESOLVED`, `ARCHIVED`, `ESCAPES_ROOT`, `DIR_MISMATCH`, `AMBIGUOUS`,
`PHASE_DIR_ALONE`, `INVALID_TOKEN`, `CONFIG_FAULT`), which the dispatch contract maps to the
handler's phase argument. Drops that come from project state, not from the caller's input
(`UNRESOLVED`, `ARCHIVED`, `AMBIGUOUS`, `CONFIG_FAULT`), keep the host's own
`${PHASE_NUMBER}`, as the handlers received it before this change; the other codes pass none.

Generic `step` dispatch (`gsd-core/references/loop-hook-dispatch.md`)
hands `context` to the handler by kind: a `ref.skill` gets `context.phase` as
its args, a `ref.agent` gets `context.phase` and `context.phaseDir` in its
prompt, and a `ref.command` gets `--phase "<context.phase>"` (never
`context.phaseDir`) and the render call's `--ws`. `gate`
and `contribution` dispatch do not: a contribution is injected verbatim and
invokes no handler.
**Invocation context is authoritative for task-local phase identity.** A
capability MUST use it over `STATE.current_phase` or artifact-order/mtime
inference when both are available — `STATE.current_phase` is project lifecycle
status, not a claim about which phase the current invocation is scoped to, and
diverges from it whenever one phase plans/verifies while another executes.

## Consequences

- The shared flag-spec validator (`src/command-arg-projection.cts`) no longer requires each `emptyEqFlags`
  name to be in `nonEmptyFlags` or `repeatableFlags`, an assert that #7509 added for every verb spec.
  `loop.render-hooks` needs `emptyEqFlags` alone, so that `--phase=` reads as `''` and a bare `--phase` is not
  refused. The validator now accepts that shape from any verb spec.
- `context` appears in the `loop render-hooks` envelope only when `--phase` is
  passed and resolves. Without `--phase`, the envelope is unchanged. A dropped `--phase`
  carries `phaseDrop`, the typed reason code, and `phaseEchoed`, the values its warning echoes
  (capped at 80 characters, JSON-quoted, escaped); an `AMBIGUOUS` drop also carries `phaseMore`, the
  count of candidates beyond the 5 listed. Tests read these fields, never the warning prose.
- An unresolvable, ambiguous, foreign-prefixed, archived-milestone-only,
  escaping, not a phase token (`INVALID_TOKEN`: unsafe characters, or a number-led token that normalizes to another
  phase such as `5abc`, unless `phase_naming` is `custom`; `isPhaseToken` in `src/phase-id.cts` owns the rule), unresolvable because `.planning/config.json` or the planning directory is unusable
  (`CONFIG_FAULT`), mismatched `--phase`/`--phase-dir`, or a `--phase-dir` with no `--phase` omits `context` and appends a warning; hooks still
  dispatch and the command does not exit non-zero. The warning is
  expected at the first `discuss:pre` of a new phase, whose directory does not exist yet.
- Call sites that take the phase from an `init.*` query get no phase number for an ambiguous
  phase, so they pass no `--phase` and cannot report `AMBIGUOUS`.
- Handlers must treat `context` as optional and fall back to their prior
  behavior when it is absent.
- A custom phase id outside the token grammar
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (a `+`, `@`, `#` or non-ASCII character, or more
  than 64 characters) drops as `INVALID_TOKEN`, so a `ref.command` handler gets no phase argument
  where it got the host's `${PHASE_NUMBER}` before. Mapping it to the host's value would not help: the
  dispatch contract checks every phase value against the same grammar before it reaches a shell
  command (a custom id may carry `$`, a backtick or a quote), so the host's own value fails that check
  too. The test `[projection]` in `tests/render-hooks-phase-bind.process.test.cjs` pins the dropped argv.

## Rationale

- **The gap is narrower than "no context exists," and that is exactly why it
  is easy to miss.** `loop-hook-dispatch.md`'s `step` → `ref.command` rule
  already does `gsd_run ${ref.command} --phase "${PHASE_NUMBER}" --raw` today
  — but `${PHASE_NUMBER}` is whatever shell variable the host workflow
  happens to hold at that call site, unvalidated and uncorrelated with the
  resolved point. Before this ADR, the `ref.skill`/`ref.agent` bullets in
  `loop-hook-dispatch.md` said nothing about a phase argument at all — so any
  point without its own bespoke, per-workflow phase-filling prose gets no
  phase argument, silently. This is not hypothetical: `nyquist`'s
  `verify:post` step (`capabilities/nyquist/capability.json`) is
  `{"ref":{"skill":"validate-phase"}}`, dispatched through `verify-work.md`'s
  generic `kind == "step"` loop (no bespoke phase-filling there, unlike
  `plan-phase.md`). `gsd-validate-phase`'s own argument contract —
  `argument-hint: "[phase number]"` and "Phase: the `<arguments>` block —
  optional, defaults to last completed phase." — silently falls back to
  artifact-order inference exactly like the originating issue describes, precisely because the
  generic dispatch path gave it nothing else to use. `plan-phase.md`'s
  `plan:pre`
  point is the exception, not the rule: the `ref.skill` calls of its §5.6
  (in `plan-phase.md` and `plan-phase/steps/plan-pre-dispatch.md`) already
  hand-fill `${PHASE}`, and do so correctly: `$PHASE` there is the
  raw token `plan-phase.md` resolves from `$ARGUMENTS` (`PHASE="${BASH_REMATCH[1]}"`),
  the same bare-tolerant spelling `resolvePhase` accepts as input and
  denotes the same phase this ADR's `context.phase` derives — not literally
  identical (`5` vs the normalized `05`), but the same phase either way — so
  §5.6's `ref.skill` lines are unchanged. Its `ref.agent` line takes the phase fields from
  the envelope by the phase-argument table in `loop-hook-dispatch.md`, and its `ref.command` line takes
  `context.phase`, with the fallback owned by the same table. Formalizing `context` as a resolver-derived,
  validated envelope field closes the gap with one seam that every point can
  rely on, instead of requiring each workflow to hand-roll its own
  phase-filling prose the way `plan-phase.md` happened to.
- **Rejected: doc-only convention (no code change).** Extend the
  `ref.skill`/`ref.agent` bullets in `loop-hook-dispatch.md` to instruct each
  host workflow to pass its own already-known `$PHASE`/`$PHASE_DIR` into the
  dispatched prompt/command by hand. Rejected because this is a prose
  contract every host workflow and every runtime adapter would re-derive or
  paraphrase independently — precisely the per-capability/per-adapter
  inference the issue rejects — and a non-Claude runtime adapter projecting
  the envelope onto a native hook payload has no prose to read from. A typed
  field is the only shape an adapter can project.
- **Rejected: `phaseDir` as an INDEPENDENT caller input.** The issue's spec has
  the caller pass both `--phase` and `--phase-dir`, each validated on its own
  with a hand-rolled path-confinement check. `--phase-dir` is accepted (see
  Decision), but never as its own source of truth, for two reasons that do not
  expire when confinement is available:
  - It would need new containment logic where `resolvePhase` already
    resolves the same fact, duplicating an invariant this repo's own
    [ADR-3473](3473-enforcement-by-construction.md) ("one owner per invariant")
    argues against. Confinement helpers exist (`tryWithinRoot` /
    `assertWithinRoot`, `src/security.cts`), but they answer only "is this
    path inside the project", not "is this the phase's directory".
  - **Confinement would not be sufficient even once written.** `--phase 05
    --phase-dir .planning/phases/07-other` names two different in-project
    phases; both survive any containment check, and the pair is still
    incoherent. Comparing the supplied directory against the token's own
    resolution is what rejects it. #4354 hardens the callee for `check
    predicate`, which is the correct fix there and complementary to this one —
    it makes an out-of-project path safe, while this makes a *wrong-phase* path
    detectable.
- **Evidence.** This is a property gap verified in-tree (above), not a
  single external bug report — the originating issue cites one, but that
  report cannot on its own distinguish "wrong phase received" from "hook
  mis-dispatched" (a separate, already-tracked concern in #3606/#3647), so
  it is not relied on here as the sole justification.

## Deviations from #4030, ruled on PR #5265

Maintainer rulings recorded at head `60fee2ba299b` (2026-10-18):

- **(a) AC3 warn-and-omit: ACCEPTED.** A rejected `--phase` (no match, ambiguous, foreign prefix, `--phase-dir` mismatch) yields a warning and no `context`; hooks still dispatch. Callers capture `X=$(gsd_run ...)` without checking exit status, so a hard failure would drop every hook; this matches the resolver stance on #4393.
- **(b) AC1 locator-derived `phaseDir`: ACCEPTED.** `phaseDir` is derived by the resolver, project-relative, from the phase locator (`.planning/phases/05-widgets`, stable across checkouts), not caller-supplied as the issue's absolute example shows. `--phase-dir` is a cross-check on `--phase`, never an independent path (see Decision); no shipped call site passes it.

## Scope notes

- Points that pass no `--phase`: `ship:pre`/`ship:post` are not given `--phase` by this change (`ship.md` takes its own phase argument); `quick.md` (`plan:pre`, `execute:post`) and `quick-batch/steps/planner-wave.md` (`plan:pre`) are task-scoped with no phase; `audit-milestone.md` (`verify:post`) is milestone-scoped. `review.md` (`review:pre`, [ADR-3997](3997-review-prompt-capability-contributions.md)) wires contributions only and takes its own phase argument, so no step handler there consumes `context`. The `REVIEWER_POINT` call in `code-review/steps/reviewer-rules.md` reads only `contribution` fragments for the reviewer, which never consume `context`, and the reviewer-lane `dispatch-step` verb resolves its own hook only to read `supportsReviewerLanes`; neither needs a phase.
- Each fenced bash block may run as its own shell (it does in Claude Code). Every call site therefore binds its phase variable in its own fence, from the first positional token of the fence's own `GSD_ARGS` capture (`${PHASE_NUMBER:-…}`, so a value the shell already holds stands; the `execute:post` fence of `execute-phase.md` always rebinds `PHASE_NUMBER`). A fence of a file that can run with no phase argument (`verify-phase-goal.md`, `secure-phase.md`, `validate-phase.md`) falls back to its `CALLER_PHASE` line, which the agent fills with the phase the caller resolved. The static check `render-hooks-phase-sites` pins those binds at every site (`OWN_BINDS`). Two kinds of site differ, and the static check lists the one variable each reads from an earlier fence (`SRC_CROSS_FENCE`): both `verify-work` hook fences read `$INIT` with `jq`, and `plan-phase` reads its own resolved `$PHASE`, because its phase can come from `--research-phase` or auto-detection and the first token of `GSD_ARGS` would name another phase. `autonomous` `execute:post`/`verify:post` and the UI contract copy the driver's loop variable `${PHASE_NUM}`, which the host substitutes, into `LOOP_PHASE` and pass that (`HOST_BOUND`). `GSD_WS` is derived from the `GSD_ARGS` capture in every call's own fence, so `--ws` never drops; a fence in a Read-loaded file (a `steps/` file or a reference) carries the #4772 note to write the parent command's argument string in place of `$ARGUMENTS`. The call-site binds read the phase with `--pick phase_number`; the workflows that already hold `$INIT` (`plan-phase`, `discuss-phase`, `secure-phase`, `validate-phase`, `verify-work`) keep their own `jq` read of it at the top of the workflow for their own use (#5289), and only `verify-work` feeds `--phase` from it. An empty phase (no positional token in `GSD_ARGS` and no filled `CALLER_PHASE`) passes no `--phase` flag: each site writes this expansion on its own variable (`${PHASE_NUMBER:+--phase} ${PHASE_NUMBER:+"$PHASE_NUMBER"}`, or `LOOP_PHASE` at the `HOST_BOUND` sites), so the envelope carries no `context` and no `phaseDrop`; `loop-hook-dispatch.md` then passes no phase argument (the phase-argument table in `loop-hook-dispatch.md` says when the host's `PHASE_NUMBER` stands in). The `[projection]` test builds the `ref.command` handler argv from the projected `loop-hook-dispatch.md` and pins that the `ref.skill` and `ref.agent` phase instructions survive the Claude and Codex projections; the maintainer accepted this proof for AC4 (ruling of 2026-11-05). The render call itself always runs, because skipping it would drop the hooks.

## Revisit if

A later ADR generalizes loop invocation context beyond `phase`/`phaseDir`
(e.g. workstream, milestone) — this ADR's `context` field would extend, not
be replaced, since the additive-envelope shape already accommodates new keys.

## References

- [ADR-857](857-capability-system.md) — capability system / loop extension points this field extends.
- [ADR-3473](3473-enforcement-by-construction.md) — "one owner per invariant"; why `phaseDir` is derived, not caller-supplied.
- `gsd-core/references/loop-hook-dispatch.md` — generic dispatch contract this ADR's `context` field extends.
- `src/phase-locator.cts`'s `resolvePhase` / `findPhaseInternal` / `searchPhaseInDir` — existing phase-token-to-directory resolution this ADR reuses rather than re-implements ([ADR-7241](7241-phase-resolution-owner.md)).
