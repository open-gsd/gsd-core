# Autopause contract

Reference for the default-off `autopause` capability (#4846, [ADR-7025](../adr/7025-autopause-host-hooks-and-clear-handoff.md)): the records it keeps, the environment each user command receives, and the operator entry. Claude Code only. For configuration keys see [Autopause Settings](../CONFIGURATION.md#autopause-settings-autopause); for the steps to turn it on see [Pause and resume unattended](../how-to/pause-and-resume-unattended.md).

## State directory

`.planning/autopause/` under the project. It is created only when a record is written. If it, or `.planning/`, is present but not a plain directory (a committed symlink), nothing is written and the operator entry reports `state-directory-unsafe`.

Which project is the session's: the Stop hook, the resume hook and the context monitor's autopause wording take the event's current directory, which follows the session's `cd`, when it is a project with autopause enabled. Otherwise they take the directory the session started in (`CLAUDE_PROJECT_DIR`), when that one is a project with autopause enabled; a relative path, or one that holds a control, format or line-separator character, is not used. Otherwise they keep the current directory.

A directory is a project when its own `.planning/` holds `config.json`, `PROJECT.md`, `ROADMAP.md`, `STATE.md`, `phases/`, `workstreams/`, `spikes/`, `sketches/` or `deliberations/`. `autopause/`, `sessions/` and handoff files do not count, and no parent directory is searched.

When the session stands outside the project, the pause request and the resume text give the `cd` command to it. The operator entry has no start directory: `/gsd-autopause`, `--request-now` and `--keep-session` report and arm the project they are run from.

For a session outside its project the Stop hook reads the `request.<pid>.json` of its Claude Code process in the project and under the event's current directory, and renames each one it acts on; acting on one of two spends both. A record from the current directory counts only when its `host_started_at` is the start time of that process, its `at` is a time from that start up to now, and it can be renamed. Of two records the one with the later `at` holds (with the same time, `keep-session`), and a record without a readable `at` is the older one.

## Records

Every record is one JSON object, at most 4096 bytes, read without following links. `<pid>` is the process id of the Claude Code process that hosts the session.

| File | Written by | Fields | Meaning |
|------|-----------|--------|---------|
| `request.<pid>.json` | `/gsd-autopause request`, `/gsd-autopause keep`, `/gsd-pause-work --request-now`, `--keep-session` | `mode` (`request-now` or `keep-session`), `at` (ISO time), `host_started_at` (ms since epoch) | `request-now`: the next Stop asks the session to pause even below the threshold. `keep-session`: the next clear stage skips `clear_command`. Replaced atomically; the Stop hook renames it to `request.<pid>.done.json` when it acts: a `request-now` record when the Stop hook asks for the pause or when the clear stage writes the pending record and attempts to start `clear_command` (even if it cannot start), whichever comes first, so a resumed session of the same process is not asked again. |
| `requested.<session_id>.json` | Stop hook | `at` (ms since epoch), `used_pct` | When this session was last asked to pause; mutes a new request for `request_interval_minutes`. |
| `pending.<pid>.json` | Stop hook | `host_pid`, `host_started_at`, `old_session_id`, `role_id`, `handoff` (`json`, `md`), `created_at` | The pause-to-resume handshake. Created exclusively before `clear_command` starts, so the command starts once per pause. Older than `pending_ttl_minutes`: ignored and removed. |
| `pending.<pid>.claimed.json` | resume hook | as `pending` | A pending record the resume hook took. |
| `resumed.<pid>.json` | resume hook | `host_pid`, `host_started_at`, `old_session_id`, `session_id`, `role_id`, `claimed_as`, `resumed_at`, `session_resume` (`ok` or `failed`), `commit` (`skipped`, `requested` or `failed`), `commit_reason` (null, or the reason `query commit` gave for committing nothing, as a plain token, else `not_committed`) | What the last resume did. `requested`: `query commit` exited 0 and did not report a non-commit. `skipped`: nothing needed committing, or the tool skipped on purpose (`skipped_commit_docs_false`, `skipped_commit_docs_phase_false`, `skipped_gitignored`, `nothing_to_commit`). `failed`: the tool exited non-zero, or reported a commit that did not happen (for example `commit_failed` or `staging_failed`, which exit 0); the session is told the removal is in the working tree. |

The handoff pair the hooks watch is the session's own role-keyed slot, `HANDOFF.latest.<role_id>.json` and `.continue-here.latest.<role_id>.md`, in `.planning/` (ADR-4962). A session without a role has no pair and is never cleared.

## Process identity

The hooks decide "this record is mine" by the host process id, found by walking the hook's own process ancestry to a `claude` executable (`ps` on POSIX). `<CLAUDE_CONFIG_DIR or ~/.claude>/sessions/<pid>.json` (`startedAt`, `sessionId`, optional `name`) is read for the session start and name and is accepted only when its start agrees with the process table within 5 seconds. That file is an unpublished Claude Code internal: when it changes or is absent, the cycle degrades to the unclaimed-handoff listing, never to a wrong claim. Windows has no reader here: the hooks degrade to the pause request and the listing, and the operator entry reports `host-process-unidentified`.

## Environment of the user commands

All four commands are honored only from `~/.gsd/defaults.json` (or `$GSD_HOME/.gsd/defaults.json`) and `GSD_AUTOPAUSE_<KEY>`; a project value is ignored. A command with no shell metacharacter is started as one program with no shell; any other is run through the platform shell. The values below are data and are never interpolated into the command text.

| Command | Runs | Environment added to the session's own |
|---------|------|-----------------------------------------|
| `guard_command` | Stop hook, before a pause request; waited for; non-zero exit skips the request | `GSD_PAUSE_USED_PCT` |
| `clear_command` | Stop hook, detached, once per pause | `GSD_CLEAR_CLAUDE_PID`, `GSD_CLEAR_SESSION_ID`, `GSD_CLEAR_SESSION_NAME`, `GSD_CLEAR_ROLE_ID`, `GSD_CLEAR_HANDOFF_JSON`, `GSD_CLEAR_CONTINUE_HERE`, `GSD_CLEAR_PENDING_FILE`, `GSD_CLEAR_CWD` |
| `claim_command` | resume hook, after the claim | `GSD_RESUME_CLAUDE_PID`, `GSD_RESUME_OLD_SESSION_ID`, `GSD_RESUME_SESSION_ID`, `GSD_RESUME_SESSION_NAME`, `GSD_RESUME_ROLE_ID`, `GSD_RESUME_HANDOFF_JSON`, `GSD_RESUME_CONTINUE_HERE`, `GSD_RESUME_CWD` |
| `context_command` | resume hook, before the handoff is consumed; stdout appended, at most 4 KB | same as `claim_command` |

GSD ships no `clear_command`: how `/clear` is typed into the session (tmux `send-keys`, an IDE macro) is the project's own.

## Operator entry

`node gsd-pause-hook.js <subcommand>`, run on the staged file in the hooks directory, is the same file as the Stop hook with an argument. It prints exactly one JSON line and exits 0 for every outcome, including a refusal. `/gsd-autopause` and the `pause-work` workflow call it.

| Subcommand | Output |
|------------|--------|
| `status` (or none) | autopause off: `{"autopause":"off","hint":…,"ignored":[…],"invalid":[…]}`. On: `autopause`, `threshold_used_pct`, `request_interval_minutes`, `pending_ttl_minutes`, `commands` (`guard`, `clear`, `claim`, `context`, each a boolean; the command text is never printed), `ignored`, `invalid`, `host` (`pid`, `via`, or null), `request` (the waiting mode or null), `pending` (boolean). |
| `arm request-now`, `arm keep-session` | `{"autopause":"on","armed":true,"mode":…,"host_pid":…}`, plus `clear_command` (`set` or `unset`) for `request-now`. Refusals set `armed:false`: autopause off (`hint`), `reason` `host-process-unidentified`, `state-directory-unsafe` or `write-failed`. No record is written on a refusal. |
| `logs` | `{"entries":[…]}`, the newest 20 `*.json` records, each with `name`, `mtime` and the fields above that are present; `unreadable:true` for a record that is oversize, malformed or not an object. |
| anything else | `{"error":"usage","usage":"status \| arm request-now \| arm keep-session \| logs"}` |

## Behavior with autopause off

The Stop hook and the resume hook print nothing and write nothing (the resume hook does not list unclaimed handoffs either), and the operator entry's `arm` writes nothing. The context monitor's WARNING and CRITICAL messages are the ones it sent before autopause existed.

## Which hook file the operator entry runs

`/gsd-autopause` and the `/gsd-pause-work` arm step run `gsd-pause-hook.js` from the `hooks` directory of the install that supplies `gsd_run`. On Claude Code, GSD chooses that install at the start of the session. The order is the project folder, the main checkout, the user configuration folder, then the plugin ([ADR-7874 D7](../adr/7874-workflow-run-context.md#d7-the-launcher)). On other runtimes, it is the install that wrote the command text. The entry does not search the current directory, and without `gsd_run` on `PATH` it reports `autopause=unavailable`. The hook runs from the project root the workflow resolved for the current directory. Which records the Stop hook reads is under [State directory](#state-directory). `logs` shows a record field only when it is a plain token of at most 64 characters. Anything else prints `(not shown)`, because record files live in the repository.
