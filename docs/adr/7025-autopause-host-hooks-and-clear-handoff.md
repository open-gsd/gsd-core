# ADR-7025: Autopause — a capability owns its behavior, `hooks.json` owns hook registration, and a per-process pending record carries the pause-to-resume handshake [Proposed]

- **Status:** Proposed
- **Date:** 2026-12-06
- **Issue:** [#7025](https://github.com/open-gsd/gsd-core/issues/7025) (this ADR); the feature it governs is [#4846](https://github.com/open-gsd/gsd-core/issues/4846) (`approved-feature`, conditions 2 and 3 of its triage verdict).
- **Builds on:** [ADR-4962](4962-per-session-pause-and-handoff-claim.md) (the role-keyed handoff, the claim marker, `state session-resume`), [ADR-857](857-capability-system.md) (capabilities and the Loop Extension Points), [ADR-3889](3889-process-exit-contract.md) (hook crash policy).
- **Does not touch:** the filename grammar, claim marker and session identity rules of ADR-4962. Autopause consumes them unchanged.
- **Supersedes:** nothing.

## Context

[#4846](https://github.com/open-gsd/gsd-core/issues/4846) proposes an opt-in cycle for an unattended session: at a context threshold a `Stop` hook asks the session to run `/gsd-pause-work`; once the session's own handoff is written, a project-supplied `clear_command` types `/clear`; a `SessionStart(clear)` hook then claims that handoff and injects it, so no human types `/gsd-resume-work`. Its triage verdict set three conditions this ADR answers:

1. **Host-hook ownership.** Every `capability.json` in the tree declares `"hooks": []`. ADR-857 defines a capability's integration only through `step`, `contribution` and `gate` over the named Loop Extension Points. `Stop` and `SessionStart` are Claude Code host lifecycle events. They fire per session, not per loop step, so they sit outside that contract.
2. **The pause-to-resume handshake.** The proposal's readiness signal ("settled and newer than the session") is a heuristic, and its single `pending.json` is last-writer-wins. ADR-4962 records that gap as a known follow-up. Autopause turns it from an edge case into a routine overnight event, because several role-holding sessions can clear within seconds of each other.
3. **Process identity.** "Is this pending record for me" is decided by the Claude Code host pid, through an unpublished internal file (`<CLAUDE_CONFIG_DIR>/sessions/<pid>.json`) with a process-ancestry fallback.

A fourth point is not in the verdict but is a property of the design: `clear_command` and its siblings are shell commands that a hook runs unattended, and the project's `.planning/config.json` is repository content.

## Decision

### 1. A capability may own behavior that is wired to a host lifecycle event; `hooks/hooks.json` stays the only owner of hook registration

`capabilities/autopause/capability.json` owns the activation key, the eight `autopause.*` config keys, the autopause operator command, its docs and its tests. It declares `"hooks": []`, as every other manifest does. The two hooks are registered through `hooks/hooks.json` and `hooks/managed-hooks-registry.cjs` like every other managed hook, so staleness tracking, `{{GSD_VERSION}}` stamping and install/uninstall have one owner.

The hooks are inert unless `autopause.enabled` is true: each reads the key first and exits with no output and no write when it is off. The capability's `runtimeCompat.supported` is `["claude"]`.

This is a documented exception to ADR-857's definition of a capability, scoped to **host-lifecycle hooks of a single runtime**. It is not a fourth integration kind: the manifest's `hooks` field is not given a new meaning, and a capability that wants a host hook does not get registration for free. A second capability that needs one writes an ADR amendment naming it.

*Failure prevented:* two registries (`hooks.json` and a manifest field) disagreeing about which hooks are installed, and a stale hook left in a user's config after an update because only one of them tracked it.

### 2. The handshake is a per-process pending record, written and consumed atomically

The single `.planning/autopause/pending.json` of the proposal is replaced by one record per Claude Code process, `.planning/autopause/pending.<host_pid>.json`.

- **Writer.** The Stop hook writes the record, with an exclusive create (`wx`), before it spawns `clear_command`. The record holds `host_pid`, `host_started_at`, `old_session_id`, `role_id` (or null), `handoff` (the two `.latest` filenames) and `created_at`. A second write for the same pid finds the record present and does nothing, so `clear_command` is spawned **exactly once** per pause.
- **Reader.** The SessionStart hook reads only `pending.<its own host_pid>.json`. It never scans other pids' records, so two roles that clear within seconds of each other do not contend for one file.
- **Consumption.** The reader claims the record by renaming it to `pending.<host_pid>.claimed.json`, then runs the ADR-4962 claim (Decision 3 there) on the handoff. A record older than 30 minutes, or one whose `old_session_id` equals the new session id, is ignored and removed.
- **Readiness.** The Stop hook treats a handoff pair as settled when both files exist, are regular files, are newer than the session floor (`host_started_at`), and have the same size and modification time on two reads one second apart. A pair that fails any of these does not spawn `clear_command`. The check decides *when to type `/clear`*. It does not decide *who owns the handoff*: ownership stays the role-keyed filename and the claim marker of ADR-4962, so a mistaken "settled" can at worst resume a slightly early handoff, never another session's.

*Failure prevented:* two sessions clearing in the same few seconds overwriting each other's pending record, and `clear_command` firing twice for one pause.

### 3. Process identity fails closed

The resume hook decides "this record is mine" from the host pid and nothing else:

1. **Fast path.** `<CLAUDE_CONFIG_DIR>/sessions/<pid>.json` (`sessionId`, `startedAt`, optional `name`), accepted only when `startedAt` and `sessionId` are consistent with the pending record.
2. **Slow path.** The hook's own process ancestry, walked to a `claude` executable (`/proc` on Linux, the process table on macOS, CIM on Windows).
3. **Both fail or disagree.** The hook claims nothing and prints the unclaimed-handoff listing.

`sessions/<pid>.json` is an unpublished Claude Code file. The dependence is named here and in `docs/reference/autopause-contract.md`, and a change in that file degrades autopause to the listing, never to a wrong claim.

*Failure prevented:* a session claiming another session's handoff because a guess about "my pid" was wrong.

### 4. Commands come from trusted configuration only

`autopause.clear_command`, `claim_command`, `context_command` and `guard_command` execute with the user's privileges, unattended, on a session event. A `.planning/config.json` that arrives with a cloned repository must not be able to set them. They are honored from `$GSD_HOME/.gsd/defaults.json` and the environment, and a project-level value is ignored with a one-line reason in the injected or logged text. The non-executable keys (`enabled`, `threshold_used_pct`, the 30-minute windows) remain project-settable.

Each command is spawned with an argument vector when it is a plain program path and through the platform shell only when the user's own configuration says so; the `GSD_CLEAR_*` environment is data and is never interpolated into the command string.

*Failure prevented:* a hostile repository turning "open the project in Claude Code" into arbitrary command execution.

### 5. Both hooks declare crash policy ALLOW

Both declare `HOOK_ON_CRASH.ALLOW` (ADR-3889). An internal error exits 0 with no decision. The Stop hook blocks only on the one explicit, bounded path of Decision 2's pause request: once per 30 minutes, never when `stop_hook_active` is set, never on a crash.

### 6. One shared reader, held to the session store by a parity guard

`hooks/lib/autopause-shared.js` is a hook-side follower of `src/session-store.cts` in the sense of ADR-4962 Decision 7: hooks cannot require the compiled CLI, so the handoff lookup exists outside the module. It is registered in the shared case table that already covers the statusline reader, and the guard fails when it is not.

## Rejected alternatives

| Alternative | Why not |
|---|---|
| A new `hostHooks` field in `capability.json` that registers hooks | A second registration owner beside `hooks.json`; the staleness and uninstall machinery would have to learn it |
| Populate the manifest `hooks` field and drop `hooks.json` entries | Every other managed hook lives in `hooks.json`; autopause would be the one hook the installer tracks differently |
| One shared `pending.json` (the proposal) | Last-writer-wins; the unattended multi-role case is the routine one |
| A resident watcher process that fires `clear_command` | Every project re-implements "when to pause" and "which handoff is mine"; a process GSD does not own is a lifecycle GSD cannot test |
| Project-settable `*_command` keys | Repository content would execute on a session event |
| Decide ownership by the readiness heuristic | A timing heuristic cannot be an ownership rule; ADR-4962's filename and claim marker already are one |
| Build it as a core feature, not a capability | The behavior is default-off, single-runtime and replaceable by the user's own `*_command`; ADR-4962 Decision 8 puts only the recovery path in core |

## Consequences

- Autopause ships as a default-off capability with two managed hooks. With it off, the hooks exit before any read or write beyond one config key.
- A project cannot enable unattended command execution by committing a config file; the user's own `defaults.json` or environment does.
- The pending-record directory is a new artifact under `.planning/autopause/`; the contract file `docs/reference/autopause-contract.md` states each record's fields and each `*_command`'s environment.
- A change to Claude Code's `sessions/<pid>.json` degrades the cycle to the unclaimed-handoff listing.
- ADR-857's definition of a capability gains one documented, scoped exception (Decision 1).

## Implementation phases

| Phase | Issue | Decisions it implements |
|---|---|---|
| 0 — this ADR | [#7025](https://github.com/open-gsd/gsd-core/issues/7025) | all |
| 1 — manifest, config keys, shared lib, parity guard (inert) | [#7026](https://github.com/open-gsd/gsd-core/issues/7026) | 1, 4 (config side), 6 |
| 2 — Stop hook | [#7027](https://github.com/open-gsd/gsd-core/issues/7027) | 2 (writer, readiness), 4, 5 |
| 3 — SessionStart(clear) resume hook | [#7028](https://github.com/open-gsd/gsd-core/issues/7028) | 2 (reader, consumption), 3, 5 |
| 4 — context-monitor signal, `pause-work` arming, the autopause operator command, docs | [#7029](https://github.com/open-gsd/gsd-core/issues/7029) | 1, docs |

## Ratification conditions

This ADR moves from `Proposed` to `Accepted` when all of these hold on `next`:

1. `capabilities/autopause/capability.json` exists with `hooks: []` and the activation key, and both hooks are registered in `hooks/hooks.json` and `hooks/managed-hooks-registry.cjs`.
2. A test runs both hooks with `autopause.enabled` unset and asserts no output and no write.
3. A test with two role-holding sessions pausing within one second asserts two distinct pending records and exactly one `clear_command` spawn each.
4. A test with a project-level `autopause.clear_command` asserts it is ignored.
5. The shared reader is registered in the ADR-4962 parity case table.

The ratifying PR edits only this file's `Status` line and the generated index.
