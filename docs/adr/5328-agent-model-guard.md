# ADR-5328: The Agent() Model Guard Rides the Isolation Guard, Recomputes Its Baseline, and Accepts a Bounded Escalation Record

- **Status:** Accepted (2026-10-18)
- **Date:** 2026-10-17
- **Issue:** [#5328](https://github.com/open-gsd/gsd-core/issues/5328) — `enhancement`, `approved-enhancement`
- **Builds on:** [ADR-4630](4630-dispatch-identity-and-isolation-decision-seam.md) (one owner of the dispatch decision), [ADR-3473](3473-enforcement-by-construction.md) (one owner per invariant)
- **Scope note:** issue triage asked for the design to be agreed on the PR before building. A maintainer accepted this ADR as written on [PR #5413](https://github.com/open-gsd/gsd-core/pull/5413) (review of head `07463dffa0`, 2026-10-18).

## Context

`init.*` resolves a model per agent (`resolveModelInternal`) and the workflows tell the orchestrator to pass it to `Agent()`. Nothing compares the model-authored `Agent()` argument with the resolver's answer, so an orchestrator can silently run `gsd-executor` on a different tier than the one configured.

## Decision

### Decision 1 — the check lives in the existing PreToolUse isolation guard

`hooks/gsd-agent-isolation-guard.js` already sees every `Agent()`/`Task()` dispatch on every runtime and is already registered; a second hook would be a second owner of the same dispatch. `evaluateDispatch` runs the isolation verdict first (a block always wins) and then `checkAgentModel` (`hooks/lib/agent-model-check.js`).

### Decision 2 — the baseline is recomputed at dispatch, not persisted next to the isolation sentinel

The issue suggested persisting resolved models when `init.*` runs. A persisted copy goes stale the moment `model_profile`, `model_overrides` or `dynamic_routing` changes; recomputing from `resolveModelInternal` cannot. The cost is a resolver load in the hook. The check passes its build seam `ensureRuntimeBuild({ tscScript: null })`, so on a cold tree it skips (allows) instead of compiling inside the hook, and never fails closed. This holds for the model check only: on a `gsd-executor` dispatch the isolation path of the same hook still runs the full `ensureRuntimeBuild()` self-heal, unchanged by this ADR.

### Decision 3 — escalation is a single-slot, unauthenticated record bounded by a 10-minute window

`resolve-execution <agent> --attempt N` writes `.gsd/model-escalation-<agent>.json` when it resolves a model different from the baseline; the guard accepts that model for 10 minutes (`ESCALATION_WINDOW_MS`, `src/model-escalation.cts`, the one owner of the file shared by the CLI and the hook) and, when the record and the dispatch both carry a session id (`CLAUDE_CODE_SESSION_ID` / hook `session_id`), only in that session. That ties an escalation to the run that asked for it without a plan identity `resolve-execution` does not have. Nothing clears the record: a clear would let a sibling plan's baseline `--attempt 0` drop an in-flight escalation of the same agent type. The record is not authenticated, so it is defence in depth, not a security boundary.

### Decision 4 — warn by default; deny blocks a wrong or omitted model

`hooks.agent_model_guard`: `"warn"` (default), `"deny"`, `false`. Under `"deny"` an omitted `model` blocks too: no stock guarded agent pins a model in its frontmatter and every stock spawn site passes `model=` when the resolved model is concrete, so an omitted one means the subagent inherits the orchestrator's model, which is the drift #5328 reports. Runtime gating reads the descriptor fact `hostBehaviors.nativeModelAliases` over the one runtime chain (`resolveActiveRuntime`: `GSD_RUNTIME` > `config.runtime` > install marker), never a runtime-name literal ([ADR-5057](5057-one-owner-per-workflow-verdict.md) §5).

## Alternatives rejected

- **A new hook.** Two owners of the dispatch decision ([ADR-4630](4630-dispatch-identity-and-isolation-decision-seam.md), [ADR-3473](3473-enforcement-by-construction.md)).
- **Persist the baseline at `init` time.** Goes stale; needs invalidation on every config write.
- **Per-plan escalation keys.** `resolve-execution` has no plan identity today; the session id gives "same run" without a new argument.

## Consequences

- A default-on warning for every Claude Code user with a `.planning/config.json`.
- `resolve-execution` gains a write side effect, only for an escalated model.
- The guard is Claude-only.

## Amendment (2026-11-11): workstream carry

The guard compares against the workstream `init --ws` selected. Written 2026-11-02, accepted 2026-11-11, [PR #5413](https://github.com/open-gsd/gsd-core/pull/5413). Builds on Decision 2: the baseline is recomputed at dispatch, never persisted as a model.

### Context

The workflows select a workstream with `--ws` on the `init` call (`gsd-core/workflows/execute-phase.md`). The PreToolUse hook never sees that flag, so it resolved the baseline from `GSD_WORKSTREAM` and the stored pointer only, and a dispatch on the model `init` reported for that workstream was warned, or blocked under `"deny"`.

### Decisions

1. `init` invoked with `--ws` on its command line records that workstream name and the time it was written, session-scoped beside the active-workstream pointer files (`recordInitWorkstream`, `src/active-workstream-store.cts`), keyed by `CLAUDE_CODE_SESSION_ID`, and only where the guard applies (`guardApplies`: Claude Code, guard not off) and the workstream's planning directory exists. An `init` without the flag never writes an entry and never clears one; no other command writes it. With no session id nothing is recorded. A session keeps its newest `INIT_WORKSTREAM_MAX_ENTRIES` workstreams, one line each, so a read-only `init --ws beta` does not displace the `alpha` of the run in progress; naming a workstream again refreshes its line. A line counts for 12 hours (`INIT_WORKSTREAM_MAX_AGE_MS`), longer than one execute-phase run.
2. The guard's baseline is the set {every workstream recorded for the dispatch's `session_id`, the `GSD_WORKSTREAM`/pointer resolution}. A dispatch passes when its model matches any of them at tier level, or when an escalation record allows it; a mismatch names every model in the set.
3. When the project has workstreams and the dispatch carries no session id, the guard cannot establish the workstream `init` used, and allows. The same holds for a session whose carry holds a line older than 12 hours, or no parseable line: the run that line stands for may still dispatch, so the guard allows instead of denying a workstream it cannot tell apart. A record keeps expired lines until they pass 7 days (`INIT_WORKSTREAM_PRUNE_AGE_MS`). Every `init` where the guard applies sweeps this project's carry files that hold no readable line from the last 7 days (an empty, unreadable or oversized file included).
4. Nothing is persisted but a workstream name. Models are recomputed at dispatch, as Decision 2 above requires.
5. `.gsd/.gitignore` has one owner, `ensureToolOwnedGsdDir` (`src/gsd-tool-dir.cts`, #5757). The escalation-record writer (`writeEscalation`, `src/model-escalation.cts`) calls it with its own marker and rules, as the dispatch-sentinel writer and the fork-probe cache do, so no second copy of the directory checks or the ignore merge exists. The owner's open of an existing `.gsd/.gitignore` has no `O_NONBLOCK`: a FIFO there blocks every caller, tracked as [#5857](https://github.com/open-gsd/gsd-core/issues/5857) and out of this ADR.

### Alternatives rejected

- **Workflow markers.** Workflow prose is out of this enhancement's scope.
- **Persist the resolved model at `init` time.** Goes stale (Decision 2).
- **Write the active-workstream pointer on `--ws`.** Changes the workstream of every later command.
- **Allow every dispatch when workstreams exist.** Leaves wrong-tier dispatches in workstream projects unflagged.

### Consequences

- `init --ws` gains a write side effect where the guard applies: one small file under the OS temp directory per session and project.
- A line expires 12 hours after the `init --ws` that wrote it. While a carry holds an expired line, the hook allows every dispatch of that session. An unflagged `init` writes and clears no entry.
- The carry is read through the bounded regular-file reader (a FIFO, a device or a file over `INIT_WORKSTREAM_MAX_BYTES`, the size of eight entries at their longest, reads as no carry) but not with `O_NOFOLLOW`. The session pointer files beside it in `os.tmpdir()` share that exposure; a planted link can only widen the accepted set by names, and the carry is not a security boundary.

## Amendment (2026-11-30): tier-family escalation

Written 2026-11-30 and amends Decision 3. It records two behaviours that the 2026-11-01 maintainer review of [PR #5413](https://github.com/open-gsd/gsd-core/pull/5413) checked and passed: the record is written on a tier-family difference only, and `escalationAllows` matches by tier family.

`resolve-execution` writes the record when the model it resolves, with `--attempt N` or `--failure-class`, is of another tier family than the baseline (`modelFamily`). The guard accepts any model of the recorded model's tier family (`escalationAllows`).

## Amendment (2026-11-30): carry reads and record corrections

Written 2026-11-30 and amends the 2026-11-11 amendment. The first two items answer Minor 1 and Nit 6 of the 2026-11-20 maintainer review of [PR #5413](https://github.com/open-gsd/gsd-core/pull/5413).

- The carry is read through the bounded regular-file reader with `noFollow`. A carry path that cannot be read as a carry (a link, a non-regular file, an unreadable or oversized file) reads as lapsed, so the hook allows. This replaces "reads as no carry" and "not with `O_NOFOLLOW`" in its Consequences.
- A record keeps a future-dated line, and the sweep keeps a file that holds one, so a clock that steps back drops nothing.
- An `init` without the flag writes no entry. Where the guard applies, its sweep can still remove a carry file that holds no readable line newer than 7 days. This narrows "never clears one" in Decision 1 and "clears no entry" in its Consequences.
- [#5857](https://github.com/open-gsd/gsd-core/issues/5857) is closed: `ensureToolOwnedGsdDir` opens an existing `.gsd/.gitignore` with `O_NONBLOCK`. This replaces the last sentence of Decision 5.

## Amendment (2026-11-30): quota recovery renews the escalation record

Written 2026-11-30, by decision of the PR author. A provider backoff of 10 minutes or more outlasts the record of Decision 3. The quota recovery step (`gsd-core/references/execute-phase-quota-recovery.md`) therefore runs its `resolve-execution` command again after the backoff sleep, before the re-dispatch. The re-run adds no marker and no carry mechanism, and Decision 3 holds unchanged. This permits that one sentence of workflow prose, an exception to "Workflow prose is out of this enhancement's scope" in the 2026-11-11 amendment.

## Amendment (2026-12-01): unusable records and carries write a warning

Written 2026-12-01. [ADR-1411](1411-resolution-provenance.md) requires that a present, unusable input differs from an absent one.

- An escalation record that is present but unusable (a link, a non-regular, unreadable, oversized or unparseable file, or another shape) is still ignored. It now writes one stderr warning that names the file. A record with a `session` that is not a string is now ignored.
- A carry that cannot be read in full still reads as before: with no readable line it reads as lapsed, and its readable lines count otherwise. It now writes one stderr warning that names the file, also when the sweep removes it or a record rewrites it.
- An absent record or carry, and an expired one, write nothing.

## Amendment (2026-12-07): one sweep reads a bounded number of carry files

Written 2026-12-07 and amends the sweep of "Amendment (2026-11-30): carry reads and record corrections". It records the bound that Minor 8 of the maintainer review of [PR #6923](https://github.com/open-gsd/gsd-core/pull/6923) led to.

- One sweep reads at most 64 carry files of the project (`INIT_WORKSTREAM_SWEEP_MAX`). When more files exist, the time of the sweep sets the file it starts at.

## Amendment (2026-12-24): the TDD gate split passes

The TDD gate split (#4696) dispatches `gsd-executor` twice, on the models of `model_overrides.gsd-executor:tdd-red` and `gsd-executor:tdd-green-refactor`. For `gsd-executor` the guard therefore accepts each of these resolved models besides the agent's own, and an omitted `model` when a gate key is `inherit`. The guard does not know which plan or gate a dispatch belongs to, so it accepts both gate models for every executor dispatch.
