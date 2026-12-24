---
id: 5328
title: Agent Model Guard
group: v1.7.0 Features
---

**Purpose:** Catch an orchestrator that dispatches a guarded GSD agent on a model other than the one GSD resolved for it (#5328).

PreToolUse hook. Besides the isolation-parameter check, on Claude Code it compares the `model` passed to `Agent()`/`Task()` for `gsd-executor`, `gsd-verifier`, `gsd-plan-checker` and `gsd-planner` with the resolved model.

**Comparison and modes:**

- Models compare at tier level: `claude-sonnet-4-6` equals `sonnet`. A pinned `model_overrides` id is compared by tier family too, so `claude-sonnet-4-5` passes for a pinned `claude-sonnet-4-6`.
- `hooks.agent_model_guard: "warn"` (default; any other stored value behaves as warn) adds model-visible context on mismatch.
- `"deny"` blocks a wrong or an omitted model.
- For `gsd-executor` the guard also accepts the model of each TDD gate key, `gsd-executor:tdd-red` and `gsd-executor:tdd-green-refactor`, because the [TDD gate split](../how-to/run-the-tdd-red-gate-on-a-stronger-model.md) dispatches on it. A gate set to `inherit` accepts an omitted `model`.
- When the model of the agent resolves to `inherit` or cannot be resolved, the guard cannot verify and allows every dispatch of that agent, also under `"deny"`. This holds when any one of the candidate workstreams resolves so.
- `"deny"` can also block a correct call. The baseline is recomputed at dispatch, so a `model_profile`, `model_overrides` or `dynamic_routing` edit between `init` and the dispatch changes it. The hook compares its payload `session_id` with the `CLAUDE_CODE_SESSION_ID` that `init` and `resolve-execution` saw, and no test pins that the two are equal. A spawn that passes no `model` blocks.
- The warning rides `hookSpecificOutput.additionalContext`. A host that ignores that field for PreToolUse shows no warning text, and `"deny"` still blocks.
- The plugin install names an agent `gsd-core:<name>` and the guard checks it as `<name>`. Another plugin's `<plugin>:gsd-planner` is no GSD agent and is not checked.
- `false` disables the guard, and `resolve-execution` then writes no record.

**Escalation records:**

- A deliberate escalation via `resolve-execution <agent>` (`--attempt N`, optionally with `--failure-class`) writes a single-slot `.gsd/model-escalation-<agent>.json`.
- The guard honours it for 10 minutes, only for a model of the same tier family; nothing clears it earlier.
- When both the dispatch and the record carry a session id, the guard honours it only if `resolve-execution` ran in that session.
- `--attempt N` records only when `dynamic_routing` `tier_models` or a quota `--failure-class` resolves a model of another tier family than the baseline. Otherwise it records nothing, so under `"deny"` pass the resolved model.
- Two plans in one wave that escalate the same agent type to different models overwrite each other's single-slot record. Under `"deny"` the first one's dispatch is blocked when the replacement model is in a different tier family (a same-family escalation passes).
- Where the guard applies at the project that `--project-dir`/`--cwd` names (else the working directory's), `resolve-execution` writes no record, and prints a stderr line, when `.gsd` or `.gsd/.gitignore` is a symlink, the directory is unwritable, or that project is not the session's working directory's (the hook reads the record there). Under `"deny"` the escalated model is then blocked.

**Workstreams:**

- When `init` runs with `--ws`, it records that workstream name for the session (`recordInitWorkstream`; the hook reads it with `peekInitWorkstream`), only where the guard applies and the workstream's planning directory exists.
- The session keeps its newest eight workstreams. Each entry counts for 12 hours, and naming the workstream again with `init --ws` restarts that time.
- A model matching any of them or the one `GSD_WORKSTREAM` or the session's pointer selects passes, and the mismatch text names every such model.
- The guard allows a session whose carry file cannot be read (a link, a non-regular, unreadable or oversized file), holds no readable entry, or holds a future-dated entry or one older than 12 hours, as the workstream `init` used cannot be established. One such entry allows every dispatch of the session, a fresh entry beside it included, until `init --ws` names that workstream again or a later `init --ws` of the session drops it after 7 days. Where workstreams exist, it allows a dispatch with no session id for the same reason.
- Each `init` where the guard applies removes this project's carry files that hold no readable entry newer than 7 days (an empty, unreadable or oversized file included). One sweep reads at most 64 files, so an `init` costs a bounded read however many sessions left one; the rest wait for a later `init`.

**Config reading:**

- The hook reads `hooks.agent_model_guard` from the root `.planning/config.json` only (a workstream-scoped `config-set` does not reach it), as strict JSON.
- A root config it cannot parse (comments, trailing commas) disables the guard, `"deny"` included, and writes a stderr warning that names the file.
- An escalation record or carry file that is present but unusable also writes one stderr warning that names the file. An absent or expired one writes none.
- The guard fails open on any inability to verify, including a root `.planning/config.json` larger than 1 MiB, so `"deny"` is not enforced then.
