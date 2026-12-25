---
id: 4846
title: Autopause
group: Context Engineering Features
---

**Command:** `/gsd-autopause [status | request | keep | logs]`, `/gsd-pause-work [--request-now | --keep-session]`

**Purpose:** Let a long unattended run (an overnight `/gsd-execute-phase`, a coordinator driving worker sessions) pause itself before context runs out, clear, and continue from its own handoff, instead of stalling at the context warning or being auto-compacted into a lossy summary. Default off, Claude Code only (ADR-7025).

**Requirements:**
- REQ-AP-01: With `autopause.enabled` unset or false, the Stop and `SessionStart(clear)` hooks MUST produce no output and no write, and the context monitor's messages MUST be unchanged.
- REQ-AP-02: With it on, at or above `autopause.threshold_used_pct` the Stop hook MUST ask the session to run `/gsd-pause-work` unattended, at most once per `autopause.request_interval_minutes`, never when `stop_hook_active` is set, and never when `guard_command` exits non-zero.
- REQ-AP-03: Once the session's own role-keyed handoff pair is settled and newer than the session, the Stop hook MUST record `pending.<host_pid>.json` exclusively and start `clear_command` detached exactly once per pause; a `keep-session` request MUST prevent it. A session without a role has no role-keyed pair: it is still asked to pause, but it is never cleared, and `/gsd-pause-work` MUST say so when autopause is on.
- REQ-AP-04: The `SessionStart(clear)` hook MUST claim only a fresh pending record addressed to its own Claude Code process, written by a different session, and MUST inject the handoff markdown (whole up to 32 KB, else its first 8 KB with the file left on disk) before the `STATE.md` excerpt and the `context_command` output. Its record MUST report the commit of the consumed handoff as `requested` only when `query commit` committed it, as `skipped` with the reason when `commit_docs`, `.gitignore` or an empty change made it commit nothing, and as `failed` with the reason, plus a note to the session, when the commit itself failed, even if `query commit` exited 0.
- REQ-AP-05: Neither hook MUST ever exit non-zero or block a session on an internal error (crash policy ALLOW).
- REQ-AP-06: `autopause.*_command` keys MUST be honored only from `~/.gsd/defaults.json` and the environment, never from a project's `.planning/config.json`.
- REQ-AP-07: `/gsd-pause-work --request-now` MUST arm a pause for the session's next stop (the Stop hook acts on it unless the context reading is missing or stale, a request was made within `request_interval_minutes`, or `guard_command` vetoes it) and write no handoff itself, and the Stop hook MUST retire that request once it acts on it, whether by asking for the pause or by writing the pending record and attempting to start `clear_command` (even if it cannot start); `--keep-session` MUST pause without the clear; with autopause off or not installed the workflow MUST print the activation hint (Claude Code) or nothing (other runtimes).
- REQ-AP-08: While autopause is on, the context monitor MUST give one signal: WARNING says to wrap up because the pause runs at the threshold, CRITICAL says context is nearly exhausted and the pause is requested at the next stop at or past the autopause threshold.
- REQ-AP-09: When the session's current directory is no autopause-enabled project and the directory it started in (`CLAUDE_PROJECT_DIR`) is one, both hooks MUST act on the start directory, a pause request and the resume text MUST name it, and the context monitor's autopause wording MUST follow its configuration (the monitor's `context_warnings`, thresholds, GSD-active check and STATE.md breadcrumb stay with the current directory).

**See also:** the design reasons are in [ADR-7025](../adr/7025-autopause-host-hooks-and-clear-handoff.md), the file contract is in [autopause-contract](../reference/autopause-contract.md), and the steps to turn it on are in [Pause and resume unattended](../how-to/pause-and-resume-unattended.md).
