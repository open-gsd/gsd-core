# Workstream Flag (`--ws`)

## Overview

The `--ws <name>` flag scopes GSD operations to a specific workstream, enabling
parallel milestone work by multiple Claude Code instances on the same codebase.

## Resolution Priority

1. `--ws <name>` flag (explicit, highest priority)
2. `GSD_WORKSTREAM` environment variable (per-instance)
3. Session-scoped active workstream pointer in temp storage (per runtime session / terminal),
   when that pointer exists and is non-blank
4. `.planning/active-workstream` file — consulted whenever step 3 has nothing to say: either
   there is no session identity at all, or there is one but it has never pointed at a
   workstream. A session that already has its own pointer (step 3) is never overridden by
   this step, even if that pointer is stale.
5. `null` — flat mode (no workstreams)

## Why session-scoped pointers exist

The shared `.planning/active-workstream` file is fundamentally unsafe when multiple
Claude/Codex instances are active on the same repo at the same time. One session can
silently repoint another session's `STATE.md`, `ROADMAP.md`, and phase paths.

GSD now prefers a session-scoped pointer keyed by runtime/session identity
(`GSD_SESSION_KEY`, `CODEX_THREAD_ID`, `CLAUDE_CODE_SESSION_ID`,
`CLAUDE_CODE_SSE_PORT`, terminal session IDs,
or the controlling TTY). This keeps concurrent sessions isolated while preserving
legacy compatibility for runtimes that do not expose a stable session key.

A session that has never set its own pointer inherits `.planning/active-workstream`
(step 4) rather than silently falling back to flat mode — this does not weaken the
isolation guarantee above: inheritance only fires when a session's own pointer is
absent, and a session that has ever set one is never repointed by the shared file.

## Session Identity Resolution

When GSD resolves the session-scoped pointer in step 3 above, it uses this order:

1. Explicit runtime/session env vars such as `GSD_SESSION_KEY`, `CODEX_THREAD_ID`,
   `CLAUDE_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_SSE_PORT`, `OPENCODE_SESSION_ID`,
   `GEMINI_SESSION_ID`, `CURSOR_SESSION_ID`, `WINDSURF_SESSION_ID`,
   `TERM_SESSION_ID`, `WT_SESSION`, `TMUX_PANE`, and `ZELLIJ_SESSION_NAME`
2. `TTY` or `SSH_TTY` if the shell/runtime already exposes the terminal path
3. A single best-effort `tty` probe, but only when stdin is interactive

If none of those produce a stable identity, GSD does not keep probing. It falls
back directly to the legacy shared `.planning/active-workstream` file.

This matters in headless or stripped environments: when stdin is already
non-interactive, GSD intentionally skips shelling out to `tty` because that path
cannot discover a stable session identity and only adds avoidable failures on the
routing hot path.

## Pointer Lifecycle

Session-scoped pointers are intentionally lightweight and best-effort:

- Clearing a workstream for one session removes only that session's pointer file.
  This returns that session to step 4 of Resolution Priority above — it goes back
  to **inheriting** `.planning/active-workstream` (if a marker exists there), not
  to flat mode. A cleared session with no marker present resolves to `null`; a
  cleared session with a marker present resolves to whatever that marker names.
  To force flat mode for a cleared session, remove the shared marker file, or use
  an explicit override such as `--ws` / `GSD_WORKSTREAM` on the command in question.
- If that was the last pointer for the repo, GSD also removes the now-empty
  per-project temp directory
- If sibling session pointers still exist, the temp directory is left in place
- When a pointer refers to a workstream directory that no longer exists, GSD
  treats it as stale state: it removes that pointer file and resolves to `null`
  until the session explicitly sets a new active workstream again

GSD does not currently run a background garbage collector for historical temp
directories. Cleanup is opportunistic at the pointer being cleared or self-healed,
and broader temp hygiene is left to OS temp cleanup or future maintenance work.

## Routing Propagation

Every workstream-scoped workflow parses the `--ws <name>` it was started with out of
`$ARGUMENTS` in each shell fence that needs it (fences are separate shells, so nothing is
carried over between them) and sets `GSD_WS`:
- `GSD_WS` is `--ws <name>` when the command was started with `--ws`, and empty otherwise
  (flat mode, backward compatible). It is always re-assigned, so a stale value never leaks in.
- A fence that does not parse the arguments starts with `: "${GSD_WS?}"`: it stops when
  `GSD_WS` was never assigned and passes when it is empty. The file says once, in prose before
  the first such fence, how the model assigns it in each shell.
- Every `: "${GSD_WS?}"; gsd_run query agent-skills <agent> ${GSD_WS:+--ws=${GSD_WS##* }}`, `gsd_run query init.*` and `gsd_run loop render-hooks`
  call in those workflows forwards it as the single token `${GSD_WS:+--ws=${GSD_WS##* }}`, and in
  `plan-phase.md` and the files under `plan-phase/` so does every other phase-scoped call: the
  probes, the gates, the plan counts, the planning record and the commits (under a
  `git.branching_strategy`, a commit takes the branch name from the roadmap it reads). The explicit
  flag has the highest priority above, so the workstream a command was started for wins over
  the session pointer and the shared marker. The single-token form is required because zsh
  does not word-split an unquoted `$GSD_WS`.
- The name may be wrapped in one pair of double or single quotes (`--ws "feature"`, `--ws 'feature'`); it selects the same workstream as the bare name. A name, quoted or bare, starts with a letter or digit and ends at its first character outside the name set (`[A-Za-z0-9][A-Za-z0-9._-]*`).
- Workflows read both `--ws <name>` and `--ws=<name>` out of `$ARGUMENTS`. `/gsd-review` is the exception: it reads only the space form and refuses `--ws=<name>` with its own error message.
- A `--ws` without a usable name (`--ws`, `--ws=`, `--ws foo/bar`, `--ws "feature x"`, `--ws -x`) stops the fence with `ERROR: --ws needs a workstream name` on stderr; it no longer selects a truncated name or falls back to the root project. When the arguments carry more than one `--ws`, the last one with a usable name wins.
- Routing suggestions (`/gsd:plan-phase {X} ${GSD_WS}`) carry the same value to the next command.
- Project and workspace lifecycle workflows (`new-project`, `new-workspace`,
  `list-workspaces`, `remove-workspace`, `update`) are root-scoped and do not forward it.

Three tests fail CI on a new call that omits the flag. `tests/agent-skills.test.cjs` scans the
`agent-skills`, `init.*` and phase-writing calls in all of `gsd-core/workflows/`.
`tests/plan-phase-workstream.test.cjs` scans every `gsd_run` call and every command suggestion
of `plan-phase.md` and the files it loads, with an exemption list that states each reason, and
every `gsd_run` call of the references `plan-phase.md` names, listing those without the flag.
`tests/render-hooks-workstream-6925.test.cjs` runs every shell fence of `gsd-core/workflows/` and
`gsd-core/references/` that calls `loop render-hooks`.

This ensures workstream scope chains automatically through the workflow:
`new-milestone → discuss-phase → plan-phase → execute-phase → transition`

## Reserved names

`none` (case-insensitive) cannot name a workstream. `--ws none`, `--ws=none`, `GSD_WORKSTREAM=none`
and a pointer of `none` are all rejected with a "reserved" error, and `workstream create` and
`workstream set` refuse it unconditionally. The one exception on the read side is a
`.planning/workstreams/none/` directory that already exists: it stays addressable with `--ws none`
so projects that used the name before it was reserved keep working (the directory name must match
exactly; `NONE` is still rejected). Such a grandfathered directory is reachable through `--ws` and
`GSD_WORKSTREAM` only, because `workstream set none` refuses unconditionally. To force flat mode,
omit `--ws`, unset `GSD_WORKSTREAM`, or clear the pointer (`workstream set --clear`). The rejection
happens before any command runs, so a stale `GSD_WORKSTREAM=none` in the environment must be unset
first. The reserved list has a single owner
(`RESERVED_WORKSTREAM_NAMES` in `src/workstream-name-policy.cts`); near-misses such as `none1` or
`nonexistent` are ordinary names.

## Directory Structure

```
.planning/
├── PROJECT.md          # Shared
├── config.json         # Shared
├── codebase/           # Shared
├── active-workstream   # Shared marker; inherited when a session has no pointer of its own
└── workstreams/
    ├── feature-a/      # Workstream A
    │   ├── STATE.md
    │   ├── ROADMAP.md
    │   ├── REQUIREMENTS.md
    │   ├── MILESTONES.md   # Per workstream: `milestone complete` writes it, init reads it
    │   ├── milestones/     # Per workstream: archived phases (`phase_archive_path`)
    │   └── phases/
    └── feature-b/      # Workstream B
        ├── STATE.md
        ├── ROADMAP.md
        ├── REQUIREMENTS.md
        ├── MILESTONES.md
        ├── milestones/
        └── phases/
```

## CLI Usage

```bash
# All gsd_run query commands accept --ws
gsd_run query state.json --ws feature-a
gsd_run query find-phase 3 --ws feature-b

# Session-local switching without --ws on every command
GSD_SESSION_KEY=my-terminal-a gsd_run query workstream.set feature-a
GSD_SESSION_KEY=my-terminal-a gsd_run query state.json
GSD_SESSION_KEY=my-terminal-b gsd_run query workstream.set feature-b
GSD_SESSION_KEY=my-terminal-b gsd_run query state.json

# Workstream CRUD
gsd_run query workstream.create <name>
gsd_run query workstream.list
gsd_run query workstream.status <name>
gsd_run query workstream.complete <name>
```
