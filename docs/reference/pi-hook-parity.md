# Pi hook and lifecycle parity

What GSD's Claude Code hooks become on [Pi](https://pi.dev). The Pi extension (`pi/gsd.cjs`) runs the same hook scripts as a subprocess bridge, so a guard behaves the same on Pi as on Claude Code where Pi's events allow it.

## Pi event contract (verified on Pi 1.3.0)

Checked by driving a real `pi` with a local OpenAI-compatible fake model that asks for tool calls (`tests/pi-hook-bridge.test.cjs`).

| Event | Payload fields | Result the bridge uses |
|---|---|---|
| `tool_call` | `toolName`, `toolCallId`, `input` (lowercase tool names) | `{ block: true, reason }` stops the call. The model sees `reason` as the tool result. Pi sends no `tool_result` for a blocked call. |
| `tool_result` | `toolName`, `toolCallId`, `input`, `content[]`, `isError` | `{ content }` replaces the model-facing content. The bridge appends advisories as extra text parts. |

Pi inputs the bridge maps to the Claude shape the hook scripts read:

| Pi tool | Pi input | Claude tool | `tool_input` sent to hooks |
|---|---|---|---|
| `write` | `path`, `content` | `Write` | `file_path`, `content` |
| `edit` | `path`, `edits[].oldText/newText` | `Edit` | `file_path`, `old_string`, `new_string` (edits joined with newlines) |
| `read` | `path` | `Read` | `file_path` |
| `bash`, `powershell` | `command` | `Bash` | `command` |
| `grep` | `pattern`, `path`, `glob` | `Grep` | `pattern`, `file_path`, `glob` |
| `find` | `pattern`, `path` | `Glob` | `glob`, `file_path` |

`path` values are sent as absolute paths (a leading `@` is dropped, `~` and relative paths are resolved against the session directory). The hooks get the complete text of each field. The limit for one field is 1,048,576 characters. For `edit`, the limit applies to the joined old text and to the joined new text. A tool with no row (for example `ls` or `gsd_dispatch`) runs no hook. A command that you type with `!` is not a model tool call, and no hook gates it. Pi's default active tools are `read`, `bash`, `edit` and `write`. The bridge covers `grep` and `find` when you enable them.

## Fail-open, and where it fails closed

Pi blocks a tool whose `tool_call` handler throws, so the bridge never throws. A missing hook script, unreadable JSON or an unexpected input allow the call. A hook blocks only by exiting 2 or printing `{"decision":"block","reason":"..."}`. A hook gives an answer when it exits 2, exits 0 with no time limit, or prints a block. All other results are no answer, and the call continues, except for the cases below. Examples are no exit status, an exit status other than 0 and 2, and a call that throws. The bridge reports each such hook one time on stderr, with the cause. In a tool call, the bridge shows a time limit in the result or in the refusal, and not on stderr. A missing Node or bash is also reported one time, because that guard did not run.

Three cases refuse instead of allowing, because an allow would be a bypass:

- A mapped tool call with a field that is longer than 1,048,576 characters does not start, and no hook runs. The reason names the Pi tool, the field and the limit. Split the input into smaller calls. A check that cannot read the input also refuses the call.
- A hook whose output exceeds 8 MiB (a guard echoes the offending path, which a model controls) blocks the call.
- `gsd-secret-read-guard.js` timing out blocks the call. Any other hook timing out allows it and adds an advisory to the result saying the check is not complete. A hook that exits 2 or prints a block keeps its block and its reason.

Hook text that reaches the model (advisories and block reasons) has control characters replaced and is cut at 4000 characters.

## Disposition of every hook

| Hook | Claude event | On Pi |
|---|---|---|
| `gsd-ensure-canonical-path.js` | SessionStart | bridged: `session_start` |
| `gsd-session-state.sh` | SessionStart | bridged: first `before_agent_start`, delivered as a custom message (opt-in `hooks.community`) |
| `gsd-prompt-guard.js`, `gsd-read-guard.js`, `gsd-worktree-path-guard.js` | PreToolUse | bridged: `tool_call` for `write`, `edit` |
| `gsd-write-guard.js` | PreToolUse | bridged: `tool_call` for `write` |
| `gsd-workflow-guard.js` | PreToolUse | bridged: `tool_call` for `write`, `edit`, `bash` |
| `gsd-secret-read-guard.js` | PreToolUse | bridged: `tool_call` for `read`, `grep`, `bash` |
| `gsd-validate-commit.sh` | PreToolUse | bridged: `tool_call` for `bash` (opt-in `hooks.community`) |
| `gsd-read-injection-scanner.js` | PostToolUse | bridged: `tool_result` for `read` |
| `gsd-phase-boundary.sh` | PostToolUse | bridged: `tool_result` for `write`, `edit` (opt-in `hooks.community`) |
| `gsd-graphify-update.sh` | PostToolUse | bridged: `tool_result` for `bash` (opt-in `graphify.auto_update`, off under `CI`) |
| `gsd-context-monitor.js` | PreCompact | bridged: `session_before_compact` |
| `gsd-context-monitor.js` | PostToolUse, SubagentStop, Stop | unsupported: it reads context metrics the Claude statusline writes; Pi has no statusline to produce them |
| `gsd-agent-isolation-guard.js` | PreToolUse | unsupported: it guards the isolation argument of Claude's `Agent` call; `gsd_dispatch` has no such parameter |
| `gsd-config-reload.js` | FileChanged | unsupported: Pi 1.3.0 has no file-change event for extensions |
| `gsd-pause-hook.js` | Stop | unsupported: autopause is a Claude-only capability that rides on the Claude Code Stop event and the statusline bridge file |
| `gsd-resume-hook.js` | SessionStart | unsupported: autopause is a Claude-only capability that rides on the Claude Code SessionStart(clear) event and the host sessions file |
| `gsd-check-update.js` | SessionStart | unsupported: its cache is read only by the Claude statusline and update banner; Pi updates through the installer or `pi update` |
| `gsd-statusline.js`, `gsd-update-banner.js` | statusLine | unsupported: Pi extensions have no statusline command |
| `gsd-check-update-worker.js`, `gsd-node-runner.sh` | internal | not run on their own |
| `gsd-cursor-*`, `gsd-windsurf-*` | other runtimes | not applicable |

The table is `PI_HOOK_DISPOSITIONS` in `pi/gsd.cjs`; a test fails if a managed hook or a `hooks.json` event has no entry.

## Known limits

- A role run by `gsd_dispatch` starts with `--no-extensions` (ADR-5559), so these guards do not run inside a dispatched role.
- Advisories raised before a tool runs reach the model with that call's result, not before it. At most 50 calls hold a pending advisory; under heavy parallel calling the oldest is dropped.
- The injection scanner receives the read result as `tool_response`; its advisory can quote scanned text, which is why advisories are sanitized and capped.
- When `GSD_HOOK_RUNTIME` is set the hooks run under it; otherwise they run under the Node that hosts Pi (`node` when Pi runs under Bun).
- On Windows, the bridge starts a hook only with a full program path. A drive-letter path or a UNC path is used as it is. A program name with no folder (`node`, `bash`) is found in the `PATH` entries that start with a drive letter. For all other values, also from `GSD_HOOK_RUNTIME` and `GSD_HOOK_SHELL`, the hook does not run. The bridge reports each such hook one time, and the call continues.
