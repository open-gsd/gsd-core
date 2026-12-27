@~/.claude/gsd-core/references/response-language-directive.md

<purpose>
Create a structured handoff (`.planning/HANDOFF.latest.<role_id>.json` with a role, `.planning/HANDOFF.<session_id>.json` without one, legacy `.planning/HANDOFF.json` with no session id) and a `.continue-here` file to preserve complete work state across sessions. The JSON provides machine-readable state for `/gsd:resume-work`; the markdown provides human-readable context. The handoff file is the pause: it belongs to the session that wrote it, and nothing is written to `paused_at` or `status: paused` in STATE.md.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

When the autopause stop message names a project directory with a `cd` command, run that command as it is, alone, before anything else: every block below runs there, and every `.planning/` path is relative to it. When it fails, stop and write no handoff.

<step name="detect">
## Context Detection

Determine what kind of work is being paused and set the handoff destination accordingly:

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
: "${GSD_WS?}"
# Check for active phase
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root)
: "${PLANNING_ROOT:?}"
phase=$(ls -t "${PLANNING_ROOT}"/phases/*/*-PLAN.md 2>/dev/null | head -1 || true)
phase=${phase:+$(basename "$(dirname "$phase")")}

# Check for active spike
spike=$(ls -t .planning/spikes/*/SPIKE.md .planning/spikes/*/DESIGN.md .planning/spikes/*/README.md 2>/dev/null | head -1 || true)
spike=${spike:+$(basename "$(dirname "$spike")")}

# Check for active sketch
sketch=$(ls -t .planning/sketches/*/README.md .planning/sketches/*/index.html 2>/dev/null | head -1 || true)
sketch=${sketch:+$(basename "$(dirname "$sketch")")}

# Check for active deliberation
deliberation=$(ls .planning/deliberations/*.md 2>/dev/null | head -1 || true)
```

- **Phase work**: active phase directory → handoff to `{planning_root}/phases/XX-name/.continue-here.md` (`{planning_root}`: the active scope's root, from `planning.inspect`)
- **Spike work**: active spike directory or spike-related files (no active phase) → handoff to `.planning/spikes/SPIKE-NNN/.continue-here.md` (create directory if needed)
- **Sketch work**: active sketch directory (no active phase/spike) → handoff to `.planning/sketches/.continue-here.md`
- **Deliberation work**: active deliberation file (no phase/spike/sketch) → handoff to `.planning/deliberations/.continue-here.md`
- **Research work**: research notes exist but no phase/spike/sketch/deliberation → handoff to `.planning/.continue-here.md`
- **Default**: no detectable context → handoff to `.planning/.continue-here.md`, note the ambiguity in `<current_state>`

If phase is detected, proceed with phase handoff path. Otherwise use the first matching non-phase path above.
</step>

<step name="identify">
## Session Identity and File Names

A pause belongs to the session that wrote it (ADR-4962). If `$ARGUMENTS` contains a newline, or any line equal to `GSD_ARGS_END`, do not run the fences below: the text would end the heredoc early and the lines after it would run as shell. Tell the user the role must be one line. The CLI decides who this session is and which two files the pause writes; this workflow never composes those names. `--role <text>` in the arguments names the role, as the last argument; the text is free-form and is handled only as data: captured once, passed only as `"$ROLE"`, never placed in a command line unquoted or inside a commit message.

```bash
# fence=pause-identify
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
ROLE=$(printf '%s\n' "$GSD_ARGS" | sed -nE 's/.*--role +(.*)$/\1/p')
_gsd_sess() { if [ -n "$ROLE" ]; then gsd_run state sessions --role "$ROLE" --pick "$1"; else gsd_run state sessions --pick "$1"; fi; }
SESSION_ID=$(_gsd_sess session_id)
ROLE_ID=$(_gsd_sess role_id)
HANDOFF_FILE=$(_gsd_sess pause_files.handoff)
CONTINUE_NAME=$(_gsd_sess pause_files.continue_here)
echo "session=${SESSION_ID:-none} role_id=${ROLE_ID:-none} handoff=${HANDOFF_FILE} continue_here=${CONTINUE_NAME}"
```

`HANDOFF_FILE` is `HANDOFF.latest.<role_id>.json` with a role, `HANDOFF.<session_id>.json` for a session without one, and `HANDOFF.json` when the session has no id (nothing could claim a handoff keyed to nobody). `CONTINUE_NAME` is `.continue-here.latest.<role_id>.md` with a role and `.continue-here.md` otherwise. Use them wherever this workflow says handoff file or continue-here file.
</step>

<step name="autopause">
## Autopause (Claude Code, opt-in)

`--request-now` and `--keep-session` are flags, matched as whole words in the arguments before any `--role` (everything after `--role` is role text, never a flag). The arming and status calls go to the staged `gsd-pause-hook.js` (`${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks`, then the project's `.claude/hooks`), run from the project root of the current directory (the Stop hook reads the record in the session's project and, when the session stands elsewhere, under its current directory), which prints one JSON line. With the hook not staged (any other runtime) this step prints `autopause=unavailable` and changes nothing. The same newline rule as the identify step applies.

```bash
# fence=pause-autopause-arm
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
FLAG_TEXT=$(printf '%s\n' "$GSD_ARGS" | sed -E 's/(^| )--role( .*)?$//')
AP_REQUEST=no
AP_KEEP=no
case " $FLAG_TEXT " in *" --request-now "*) AP_REQUEST=yes;; esac
case " $FLAG_TEXT " in *" --keep-session "*) AP_KEEP=yes;; esac
AP_MODE=none
if [ "$AP_REQUEST" = yes ]; then AP_MODE=request-now; fi
if [ "$AP_KEEP" = yes ]; then AP_MODE=keep-session; fi
if [ "$AP_REQUEST" = yes ] && [ "$AP_KEEP" = yes ]; then
  echo "autopause=conflict"
else
  AP_ROOT=$(gsd_run query project-context --raw 2>/dev/null) || AP_ROOT=""
  [ -n "$AP_ROOT" ] || AP_ROOT=$PWD
  AP_HOOK=""
  AP_HOME_HOOKS="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks"
  if [ -f "$AP_HOME_HOOKS/gsd-pause-hook.js" ]; then
    AP_HOOK="$AP_HOME_HOOKS/gsd-pause-hook.js"
  elif [ -f "$AP_ROOT/.claude/hooks/gsd-pause-hook.js" ]; then
    AP_HOOK="$AP_ROOT/.claude/hooks/gsd-pause-hook.js"
  fi
  if [ -z "$AP_HOOK" ]; then
    echo "autopause=unavailable mode=$AP_MODE"
  elif [ "$AP_MODE" = none ]; then
    (cd "$AP_ROOT" && node "$AP_HOOK" status)
  else
    (cd "$AP_ROOT" && node "$AP_HOOK" arm "$AP_MODE")
  fi
fi
```

Act on the output:

- `autopause=conflict`: tell the user `--request-now` and `--keep-session` cannot be combined, and stop.
- `--request-now`, JSON with `"armed":true`: print `Autopause: a pause is requested; the Stop hook asks this session to run /gsd:pause-work at its next stop, unless the context reading is missing or stale, a request was already made within autopause.request_interval_minutes, or guard_command vetoes it.` When the JSON carries `"clear_command":"unset"`, add `No clear_command is configured: the session pauses but is not cleared.` Stop here: this invocation writes no handoff, because the Stop hook asks the session for a plain pause.
- `--request-now`, anything else (`"armed":false`, `autopause=unavailable`): print the JSON's `reason` or `hint`, or `autopause hooks are not installed (Claude Code only)`, and continue with the normal pause below, so the work is not left unsaved.
- `--keep-session`: continue with the normal pause; the Stop hook then skips the clear for this session. When it did not arm, print the same `reason`, `hint` or not-installed line.
- No flag, JSON with `"autopause":"on"`: continue with the normal pause and remember whether `commands.clear` is `true`, for the confirm step.
- No flag, JSON with `"autopause":"off"`: continue with the normal pause and remember the JSON's `hint`, for the confirm step.
- No flag, `autopause=unavailable`: continue with the normal pause and print nothing about autopause.
</step>

<step name="gather">
**Collect complete state for handoff:**

1. **Current position**: Which phase, which plan, which task
2. **Work completed**: What got done this session
3. **Work remaining**: What's left in current plan/phase
4. **Decisions made**: Key decisions and rationale
5. **Blockers/issues**: Anything stuck
6. **Human actions pending**: Things that need manual intervention (MCP setup, API keys, approvals, manual testing)
7. **Background processes**: Any running servers/watchers that were part of the workflow
8. **Files modified**: What's changed but not committed
9. **Outstanding async external jobs**: any `.planning/async-jobs/*.json` manifests for non-terminal jobs — record job id, backend, status, expected artifacts, verification + resume commands, and any watcher/daemon state. Do NOT cancel the external job; it keeps running across the pause.
10. **Blocking constraints**: Anti-patterns or methodological failures encountered during this session that a resuming agent MUST be aware of before proceeding. Only include items discovered through actual failure — not warnings or predictions. Assign each constraint a `severity`:
   - `blocking` — The resuming agent MUST demonstrate understanding before proceeding. The discuss-phase and execute-phase workflows will enforce a mandatory understanding check.
   - `advisory` — Important context but does not gate resumption.

Ask user for clarifications if needed via conversational questions, except in an unattended pause. A pause is unattended when the autopause Stop hook asked for it (its stop message names the autopause threshold and says to run the pause unattended): nobody is there to answer, and the session is cleared once the handoff settles. Then ask nothing. Measure every item from the files, git and STATE.md, and write `unknown` in the handoff for anything that cannot be measured.

**Also inspect SUMMARY.md files for false completions:**
```bash
: "${GSD_WS?}"
# Check for placeholder content in existing summaries
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root)
: "${PLANNING_ROOT:?}"
grep -l "To be filled\|placeholder\|TBD" "${PLANNING_ROOT}"/phases/*/*.md 2>/dev/null || true
```
Report any summaries with placeholder content as incomplete items.
</step>

<step name="write_structured">
**Write structured handoff to `.planning/${HANDOFF_FILE}`** (from the identify step):

```bash
timestamp=$(gsd_run query current-timestamp full --raw)
```

```json
{
  "version": "1.0",
  "timestamp": "{timestamp}",
  "session_id": "{SESSION_ID, or null when none}",
  "role": "{the role text as given, or null}",
  "role_id": "{ROLE_ID, or null}",
  "phase": "{phase_number}",
  "phase_name": "{phase_name}",
  "phase_dir": "{phase_dir}",
  "plan": {current_plan_number},
  "task": {current_task_number},
  "total_tasks": {total_task_count},
  "status": "paused",
  "completed_tasks": [
    {"id": 1, "name": "{task_name}", "status": "done", "commit": "{short_hash}"},
    {"id": 2, "name": "{task_name}", "status": "done", "commit": "{short_hash}"},
    {"id": 3, "name": "{task_name}", "status": "in_progress", "progress": "{what_done}"}
  ],
  "remaining_tasks": [
    {"id": 4, "name": "{task_name}", "status": "not_started"},
    {"id": 5, "name": "{task_name}", "status": "not_started"}
  ],
  "blockers": [
    {"description": "{blocker}", "type": "technical|human_action|external", "workaround": "{if any}"}
  ],
  "async_jobs": [
    {"manifest": ".planning/async-jobs/{job}.json", "job_id": "{id}", "backend": "{backend}", "status": "running", "submit_command": "{cmd}", "submitted_at": "{iso8601}", "expected_artifacts": ["..."], "verification_command": "{cmd}", "resume_command": "{cmd}"}
  ],
  "human_actions_pending": [
    {"action": "{what needs to be done}", "context": "{why}", "blocking": true}
  ],
  "decisions": [
    {"decision": "{what}", "rationale": "{why}", "phase": "{phase_number}"}
  ],
  "uncommitted_files": ["XY path", "..."],  # #3968: MEASURED — see below
  "next_action": "{specific first action when resuming}",
  "context_notes": "{mental state, approach, what you were thinking}"
}
```

Any recorded `async_jobs` entries are the primary resume context on the next session — check them first before treating a PLAN-without-SUMMARY as incomplete work.

**`uncommitted_files` is measured, never asserted (#3968).** Populate it from an actual call,
not from memory — a narrated `[]` over a dirty tree is how 14 plans' worth of uncommitted
code went invisible in the wild:
```bash
UNCOMMITTED=$(git status --porcelain)
# One array entry per line ("XY path"); truncate the list at 50 entries and note the
# elided count, but NEVER round it to empty — a non-empty porcelain output is the single
# most load-bearing fact a resume session needs.
```
</step>

<step name="write">
**Write handoff to the path determined in the detect step**, with `${CONTINUE_NAME}` as the file name (e.g. `{planning_root}/phases/XX-name/${CONTINUE_NAME}`, `.planning/spikes/SPIKE-NNN/${CONTINUE_NAME}`, or `.planning/${CONTINUE_NAME}`):

```markdown
---
context: [phase|spike|sketch|deliberation|research|default]
phase: XX-name
task: 3
total_tasks: 7
status: in_progress
last_updated: [timestamp from current-timestamp]
---

# BLOCKING CONSTRAINTS — Read Before Anything Else

> These are not suggestions. Each constraint below was discovered through failure.
> Acknowledge each one explicitly before proceeding.

- [ ] CONSTRAINT: [name] — [what it is] — [structural mitigation required]

**Do not proceed until all boxes are checked.**

_If no constraints have been identified yet, remove this section._

## Critical Anti-Patterns

| Pattern | Description | Severity | Prevention Mechanism |
|---------|-------------|----------|---------------------|
| [pattern name] | [what it is and how it manifested] | blocking | [structural step that prevents recurrence — not acknowledgment] |
| [pattern name] | [what it is and how it manifested] | advisory | [guidance for avoiding it] |

**Severity values:** `blocking` — resuming agent must pass understanding check before proceeding. `advisory` — important context, does not gate resumption.

_Remove rows that do not apply. The discuss-phase and execute-phase workflows parse this table and enforce a mandatory understanding check for any `blocking` rows._

<current_state>
[Where exactly are we? Immediate context]
</current_state>

<completed_work>

Completed Tasks:
- Task 1: [name] - Done
- Task 2: [name] - Done
- Task 3: [name] - In progress, [what's done]
</completed_work>

<remaining_work>

- Task 3: [what's left]
- Task 4: Not started
- Task 5: Not started
</remaining_work>

<decisions_made>

- Decided to use [X] because [reason]
- Chose [approach] over [alternative] because [reason]
</decisions_made>

<blockers>
- [Blocker 1]: [status/workaround]
</blockers>

## Required Reading (in order)
<!-- List documents the resuming agent must read before acting -->
1. [document] — [why it matters]
1. `.planning/METHODOLOGY.md` (if it exists) — project analytical lenses; apply before any assumption analysis

## Critical Anti-Patterns (do NOT repeat these)
<!-- Mistakes discovered this session that must be structurally avoided -->
- [ANTI-PATTERN]: [what it is] → [structural mitigation]

## Infrastructure State
<!-- Running services, external state, environment specifics -->
- [service/env]: [current state]

## Pre-Execution Critique Required
<!-- Fill in ONLY if pausing between design and execution (e.g. spike design done, not yet run) -->
- Design artifact: [path]
- Critique focus: [key questions the critic should probe]
- Gate: Do NOT begin execution until critique is complete and design is revised

<context>
[Mental state, what were you thinking, the plan]
</context>

<next_action>
Start with: [specific first action when resuming]
</next_action>
```

Be specific enough for a fresh Claude to understand immediately.

Use `current-timestamp` for last_updated field. You can use init todos (which provides timestamps) or call directly:
```bash
timestamp=$(gsd_run query current-timestamp full --raw)
```
</step>

<step name="record_session">
Record where this session stopped. This is the only STATE.md write a pause makes: it never writes `paused_at` or `status: paused`, because the pause is the handoff file (ADR-4962). Put the one-line stopping point in the heredoc (a single line, no role text):

```bash
# fence=pause-record
: "${GSD_WS?}"
STOPPED=$(cat <<'GSD_STOP_EOF'
Paused at [X]/[Y]: [next action]
GSD_STOP_EOF
)
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root)
: "${PLANNING_ROOT:?}"
STATE_FILE=""
if [ -f "${PLANNING_ROOT}/STATE.md" ]; then
  if [ -n "$SESSION_ID" ] && [ -n "$ROLE" ]; then
    gsd_run state record-session --stopped-at "$STOPPED" --session "$SESSION_ID" --role "$ROLE" ${GSD_WS:+--ws=${GSD_WS##* }} >/dev/null && STATE_FILE="${PLANNING_ROOT#"$PWD"/}/STATE.md"
  elif [ -n "$SESSION_ID" ]; then
    gsd_run state record-session --stopped-at "$STOPPED" --session "$SESSION_ID" ${GSD_WS:+--ws=${GSD_WS##* }} >/dev/null && STATE_FILE="${PLANNING_ROOT#"$PWD"/}/STATE.md"
  else
    gsd_run state record-session --stopped-at "$STOPPED" ${GSD_WS:+--ws=${GSD_WS##* }} >/dev/null && STATE_FILE="${PLANNING_ROOT#"$PWD"/}/STATE.md"
  fi
fi
echo "state_file=${STATE_FILE:-none}"
```

With no STATE.md (a spike or sketch with no project state) the record step is skipped and the pause still writes its files; no session record exists then, so `/gsd:next` and `/gsd:resume-work` need the same `--role <text>` to find a role pause.
</step>

<step name="commit">
```bash
: "${GSD_WS?}"
gsd_run query commit "docs(pause): [context-name] paused at [X]/[Y]" --files [handoff-path] ".planning/${HANDOFF_FILE}" ${STATE_FILE:+"$STATE_FILE"} ${GSD_WS:+--ws=${GSD_WS##* }}
```
</step>

<step name="confirm">
```
✓ Handoff created:
  - .planning/${HANDOFF_FILE} (structured, machine-readable)
  - [handoff-path] (human-readable)

Current state:

- Context: [phase|spike|deliberation|research]
- Location: [XX-name or SPIKE-NNN]
- Task: [X] of [Y]
- Status: [in_progress/blocked]
- Blockers: [count] ({human_actions_pending count} need human action)
- Committed handoff

To resume: /gsd:resume-work

```

Then add one autopause line from the autopause step, when it printed anything:

- autopause on with a clear command and a role (`ROLE_ID` from the identify step is set): `Autopause: on. This session is cleared once the handoff settles, then resumed from it automatically.`
- autopause on with a clear command and no role: `Autopause: on, but this session has no role, so it is asked to pause and is never cleared. Run /gsd:pause-work --role <text> once to give it one.`
- autopause on without one: `Autopause: on, but no clear_command is configured, so the session is not cleared.`
- `--keep-session` armed: `Autopause: this session is kept; it is not cleared.`
- autopause off: the hint the autopause step printed.
</step>

</process>

<success_criteria>
- [ ] Context detected (phase/spike/deliberation/research/default)
- [ ] .continue-here.md created at correct path for detected context
- [ ] Required Reading, Anti-Patterns, and Infrastructure State sections filled
- [ ] Pre-Execution Critique section filled if pausing between design and execution
- [ ] Committed handoff
- [ ] User knows location and how to resume
</success_criteria>
