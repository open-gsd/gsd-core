# GSD CLI Tools Reference

> Reference for the `gsd-tools` CLI (`gsd-core/bin/gsd-tools.cjs`). For slash commands and user flows, see [Command Reference](COMMANDS.md). Return to [docs index](README.md).

---

## Overview

`gsd-tools.cjs` centralizes config parsing, model resolution, phase lookup, git commits, summary verification, state management, and template operations across GSD commands, workflows, and agents.


|                    |                                                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Shipped path**   | `gsd-core/bin/gsd-tools.cjs`                                                                                                                                                                      |
| **Implementation** | 20 domain modules under `gsd-core/bin/lib/` (the directory is authoritative)                                                                                                                        |
| **Status**         | Primary runtime command surface for orchestration, workflows, and automation. |


**Usage (CJS):**

```bash
node gsd-tools.cjs <command> [args] [--raw] [--cwd <path>]
```

### The two launchers: `gsd_run` and `gsd_exec`

GSD has two launchers. Claude Code can allow each `gsd_run` call without a question, because no `gsd_run` verb runs a command of the caller or installs executable code. The verbs that do so run only through `gsd_exec`, and Claude Code asks for your permission for a `gsd_exec` call.

| Launcher | Verbs |
| -------- | ----- |
| `gsd_exec` | each verb. Only it runs `run-with-timeout`, `check predicate`, `check prohibition-enforcement`, `capability install` and `capability update`. |
| `gsd_run` (and `gsd-tools`) | each other verb |

`gsd_run` refuses a verb that only `gsd_exec` runs. It runs nothing, exits `2`, and prints the call to use. With `--json-errors` the reason is `wrong_launcher`. No flag and no environment variable changes the launcher. The MCP server, the `gsd_invoke` tool and the editor extension use the `gsd_run` side.

The build gates, the test gates and `check predicate` run a command, so Claude Code asks for permission for each of them.

`gsd_run` and `gsd-tools` also write only where GSD writes. A call that names a different place exits `2` with the reason `wrong_launcher`, and prints the `gsd_exec` call. It writes nothing at that place. `gsd_exec` accepts each of these verbs with each path. The list of permitted places is in [Where `gsd_run` writes](explanation/security-model.md#where-gsd_run-writes).

| Verbs | Places that `gsd_run` accepts |
| ----- | ----------------------------- |
| `frontmatter set`, `frontmatter merge`, `intel patch-meta`, `prompt-budget --output-prompt` and `--output-metadata`, `review-lane invoke` and `dispatch-step --run-dir`, the `--manifest` of `worktree create` and `record-agent`, `uat complete-session` and `verification append-audit` | the `.planning` folder or the temporary folder |
| `generate-dev-preferences` (`--output`) | the same, or the project instruction file |
| `generate-claude-md`, `generate-claude-profile` (`--output`, or `claude_md_path`) | the same, or an `.md` file of a project with a `.planning` folder. Inside a runtime configuration folder, only the instruction file. |
| `write-profile` (`--output`, `--profile-path`) | the same, or the user profile file in a configuration folder |
| `worktree create --path`, `worktree worker-record` and `worker-complete --path` | below `.claude/worktrees` of the project, or the temporary folder |
| `capability set`, `enable`, `disable`, `effort sync`, `restore-custom-files` (`--config-dir`) | a configuration folder that the installer computes, or the temporary folder. `restore-custom-files` does not restore a settings file. |
| `capability remove` | only files below the folder of the capability. A removal that changes a settings file of the runtime needs `gsd_exec`. In a project, a link in the capability store blocks the removal. |
| `from-gsd2 --path` | a root whose `.planning` folder is in that root or is a planning store, as for `--cwd`. The command writes fixed names below `<folder>/.planning`. |
| `commit-docs-guard enable` and `disable`, `worktree set-baseref` | none: use `gsd_exec` |

**Global flags (CJS):**


| Flag                | Description                                                                  |
| ------------------- | ---------------------------------------------------------------------------- |
| `--raw`             | Machine-readable output (JSON or plain text, no formatting)                  |
| `--cwd <path>`      | Override working directory (for sandboxed subagents)                         |
| `--ws <name>`       | Workstream context for `.planning/workstreams/<name>` paths |
| `--run <id>`        | Act on the workstream of a run, and replace `@run:<key>` in the arguments. See [Run Commands](#run-commands). |
| `--pick <field>`    | Extract one field from a command's JSON output — see [`--pick <field>` contract](#--pick-field-contract) below |

These global flags are read once, before the command runs, and are never passed on to the command. The full global set is recorded under `global` in [`CLI-SURFACE-MANIFEST.json`](CLI-SURFACE-MANIFEST.json). Besides the flags above, it includes `--project-dir`, `--default`, `--json-errors` and `--exit-contract=<v>`. Global flags are read only before a bare `--`, so a `--cwd`, `--pick`, `--raw` or `-h` after it is passed to the command instead of being taken by gsd-tools (#4863). `--json-errors` and `--exit-contract=<v>` are the exception for most commands: they apply wherever they appear and are removed from the command's arguments, including the child argv of `run-with-timeout 30 -- <child command>`. Commands that take a whole argument list after `--` (`review-scope select … -- <review arguments>`, `review-lane explicit-from-argv`, `quick-batch parse-args -- <arguments>`) are the exception to that: there, every token after `--` is the command's own, `--json-errors` and `--exit-contract` included. Every `--raw` before a bare `--` is read as the flag, also a repeated one and one where a value is expected, except in `run-with-timeout`, whose arguments belong to the command it runs.

---

### A verb that this version does not have

The installed text can be newer than the tools. The text then calls a verb that the tools do not have. The command exits `1` with the reason `sdk_unknown_command`, and the message ends with this line:

```text
gsd-core <version> does not have "<verb>". If the installed text is newer than the tools, update: npx -y @opengsd/gsd-core@latest
```

With `--json-errors` the same line is the last line of `message`. The line omits the version when the tools cannot read it. A call that has a known verb and bad arguments does not get the line.

### A failed call in a script

A shell block must stop when a GSD call fails. Read a setting in this form:

```bash
X=$(gsd_run query config-get <key> --default <value> --raw) || exit
```

`--default` gives the value for an absent key. `|| exit` stops the block for each other failure and keeps the status of the call.

Do not use `2>/dev/null || echo <value>`. It hides the error text, and the script continues with a value that the project did not set. In a function that runs inside `$( )`, `exit` ends only the subshell, so the outer assignment also needs `|| exit`.

---

### Command flags and the CLI surface manifest

Each command declares its flags in one place, `src/cli-surface.cts` ([ADR-4909](adr/4909-shipped-surface-contract-seam.md) D1). [`docs/CLI-SURFACE-MANIFEST.json`](CLI-SURFACE-MANIFEST.json) is generated from those declarations. For each command it lists:
- the command name and its aliases;
- how many positional words it takes, and whether further words may appear among the flags (`freePositionals`), and whether a short flag such as `-n` is refused instead of read as a word (`rejectShortFlags`);
- each flag and its kind;
- the flags it requires;
- the inputs a call must pass (`needs`): groups of which a call passes at least one member, each a flag name or `<N>` for N positional words;
- the flags a call in shipped text must pass although the command accepts the call without them (`callSiteFlags`), for the commands that declare any;
- whether any `--name` is a field of the caller's own (`openFields`, for `state patch`);
- the global value flags it refuses before they are consumed (`rejectedGlobalFlags`), for the commands that declare any;
- the flags it accepts and ignores (`ignored`), for the commands that declare any;
- whether the command reads the active workstream.

Regenerate the manifest with `npm run gen:cli-surface-manifest`. `npm run lint:generated-sync` fails when it is stale.

| Flag kind in the manifest | Accepted form |
| --- | --- |
| `value` | `--name <value>`. If the next token is missing or starts with `--`, the flag counts as absent. |
| `value-or-bare` | As `value`, but a bare `--name` means "present and empty". |
| `boolean` | `--name` |
| `optional-value` | `--name` with or without a value |
| `repeatable` | `--name <value>` any number of times; every non-empty value is kept, in order. An empty value counts as none, except where the command reads a literal empty value (`emptyValue`, `emptyEq`). |
| `list` | `--name a b c`. The values run until the command's next list flag, and repeated runs merge. |
| `multiword` | `--name some words`. The words run until the next `--` token and are joined with spaces. |

A flag listed under `verbatim` takes the next token as its value whatever that token starts with, so a plan that begins with `---` is a value of `quick-batch cleanup-entry --plan-content`, not an unknown flag (also `quick-batch complete --description`, `merge-routing --detail` and `parse-args --text`). A command whose manifest entry lists `eq` also accepts those flags as `--name=<value>`. The flags listed under `nonEmpty` must have a value whenever they are passed; `emptyValue` and `emptyEq` name the ones for which a literal empty value (`--name ''`, `--name=`) still counts as a value. When a flag is repeated, the first occurrence wins, except for repeatable flags (see `lastWins` and `refusedIfRepeated` below) and the flags listed under `single` (`singleFlags` in `src/cli-surface.cts`): each of those may occur once, and a second occurrence (`--name <value>`, a bare `--name`, or `--name=<value>` when the flag is also listed under `eq`) is a usage error, even when both give the same value. A command with `passthroughAfter: "--"` does not check anything after a literal `--`. For repeatable flags the manifest also lists `lastWins` (the last value is read) or `refusedIfRepeated` (a second occurrence is refused, as for `refactor --phase`; the phase of the `init` verbs, `phase complete` and `phase list-plans` accepts a second value only when it names the same phase). A repeatable flag with neither is a list whose every value is used (`prompt-budget --plan-file`, `verification fingerprint --files`, `check evaluation-scope --pathspec`). `bareEmpty` (a bare `--name` is present and empty) is listed for plain and repeatable flags alike. `refactor evaluate --since` needs a value when it is passed; `--since=` is accepted.

**`--json` where the output is JSON anyway.** `--json` is not a global flag: a command takes it only if its manifest entry lists it, under `flags` where the command declares it as its own (it changes the output of `audit-open`, `validate context` and others; some, `audit-open acknowledge` and `assumption-delta scan` among them, print the same with or without it) or under `ignored`. A command of the `init`, `state`, `phase`, `phases`, `roadmap`, `verify`, `validate`, `verification`, `quick-batch`, `claude-orchestration`, `refactor`, `graphify` and `check` families that lists it under `ignored` accepts it after the subcommand and drops it before the command reads its arguments, except in the value slot of a flag that takes a value (there the call is refused), so `roadmap analyze --json` answers exactly as `roadmap analyze` does. These are the commands that ignored the flag before their flags were declared; the ones that refused it still do, as do `audit-uat run` and the `--descriptions` form of `phase add-batch`. `init quick` still reads it as part of the description, and `state patch` as a field name or value. Before the subcommand (`phases --json clear`) it is not accepted. A new command does not take `--json` unless it declares it.

An argument that is exactly `{GSD_WS}`, the placeholder shipped texts write in prompts for `--ws <name>`, is a usage error that exits 1, unless it is the value of a flag that takes one. It is refused as an optional value (`--wave {GSD_WS}`), inside a list (`--files {GSD_WS}`), as the second word of a value of several words (`--title Next {GSD_WS}`: only the word right after the flag counts as its value), and where `state patch` reads a field name, would drop the word, or gets it after its JSON form. The exceptions: the `worktree` commands and `run-with-timeout` refuse it with exit 2, `planning inspect` and `capability trust` refuse it in words of their own, and a disabled capability answers `disabled`.

A declared command rejects bad arguments before it does any work. Each rejection exits non-zero with reason `usage`, which `--json-errors` reports as `reason: "usage"`:

| Input | Message names |
| --- | --- |
| A flag the command does not declare | the flag, and the flags it accepts |
| A required flag missing, or given an empty value | `missing required flag --name` |
| A flag that must not be empty given without a value | `Missing value for --name` |
| A `single` flag given more than once | `--name given more than once` |
| A positional word the command does not take | the word |

Every command declares its flags. Three families answer a rejection their own way: `windows` reports reason `windows_usage`, a `worktree` command exits 2, and `eval score` exits 1. An overlay capability's commands belong to their author: they are not declared and not in the manifest.

`profile-questionnaire`, `profile-sample`, `write-profile`, `generate-dev-preferences`, `generate-claude-md` and `generate-claude-profile` accept `--json` and ignore it.

---

### `--pick <field>` contract

`--pick <field>` runs `<command>` as normal, parses its stdout as JSON, and
extracts one field by name (dotted paths and `[N]` array indices are
supported, e.g. `a.b.c`, `directories[-1]`). As of ADR-3473 §8.4 / #3884, the
three possible outcomes are distinguished **by exit code**, never by an
ambiguous empty string:

| Outcome | stdout | stderr | Exit code |
| --- | --- | --- | --- |
| Field present | The field's value, coerced to a string | (none) | `0` |
| Field present and is an object, or an array holding an object or array | The value as compact JSON (what `jq -c` prints for the same path) | (none) | `0` |
| Field absent (missing key, out-of-range index, dotted path partially missing, or a non-object JSON root) | empty | Diagnostic naming the field and the available top-level keys (or the actual JSON root type) | `1` (`pick_field_absent`) |
| Command output is not JSON (including `--raw` output, which is plain text/human-readable, not JSON) | empty | Diagnostic saying the output was not JSON | `1` (`pick_output_not_json`) |

A `null` or empty-string (`''`) field value is a real answer, not an absence
— it still prints (an empty line) at exit **0**. Only the *absence of the
field itself* is a failure. This is why `--raw` and `--pick` are, in
practice, mutually exclusive: `--raw` output is not JSON, so combining them
always hits `pick_output_not_json`.

**This replaces the previous behavior.** Before #3884, an absent field (or
non-JSON output) silently printed an empty string at exit `0` — indistinguishable
from a field that genuinely held `null` or `''`. That coercion is gone. This
shell form reads a field:

```bash
X=$(gsd_run query some.command --pick some_field) || X=unknown
```

The `|| X=unknown` arm runs when the command fails or the field is absent. It does
not run only because the value is empty. Use a value that is not a normal answer.
`--pick` takes no default. See [A failed call in a script](#a-failed-call-in-a-script).

---

## State Commands

Manage `.planning/STATE.md` — the project's living memory.

```bash
# Load full project config + state as JSON
node gsd-tools.cjs state load

# Output STATE.md frontmatter as JSON
node gsd-tools.cjs state json

# Update a single field. Frontmatter keys are projections of body fields —
# write the body field (see COMMANDS.md#state-update-field-value).
node gsd-tools.cjs state update <field> <value>

# Get STATE.md content or a specific section
node gsd-tools.cjs state get [section]

# Batch update multiple fields
node gsd-tools.cjs state patch --field1 val1 --field2 val2

# Set the plan position from the phase's plan files
node gsd-tools.cjs state advance-plan
# The current plan is the first plan, in file-name order, that has no completion record
# (no SUMMARY, or one with `status: blocked`). `N of M` is its place among the plans that
# are not superseded, and their number. A position or total in STATE.md that says otherwise
# is corrected in the header and in Current Position. The phase is the one STATE.md names.
# When no labeled plan position can be parsed (e.g. ## Current Position drifted
# to pure narrative prose), declines with reason "plan_position_unreadable" plus
# the disk-derived counts and the exact labeled lines to re-insert; STATE.md is
# left byte-identical.
# It does not move past the plan the position names when that plan's SUMMARY says
# `status: blocked`: `advanced: false`, reason "plan_blocked", exit 0, STATE.md
# unchanged. Run the plan again, or retire it with `status: superseded`.
# See "`state advance-plan`: what it reports" below.

# Record execution metrics
node gsd-tools.cjs state record-metric --phase N --plan M --duration Xmin [--tasks N] [--files N]

# Recalculate progress bar
node gsd-tools.cjs state update-progress

# Add a decision
node gsd-tools.cjs state add-decision --summary "..." [--phase N] [--rationale "..."]
# Or from files:
node gsd-tools.cjs state add-decision --summary-file path [--rationale-file path]
# Text with line breaks is stored over several lines. STATE.md gets a blank line after
# the first, so state-snapshot reads the first line only (and indented lines under it);
# a later line of a decision or blocker that starts with "- " reads as an entry of its own.
# Text-file inputs (--summary-file, --rationale-file, --text-file, --note-file) are
# read once and copied into STATE.md, so any readable regular file of up to 256 KiB is
# accepted, including one in a temp/scratch directory outside the project; a relative
# path resolves against the project root. A file that cannot be read, a FIFO, device
# or directory, a file over 256 KiB, a required field left blank (an empty or
# whitespace-only --summary, --text or --note, inline or as a file), or a missing
# STATE.md is refused on stderr with a non-zero exit (reason "usage") and STATE.md is
# not touched. A blank rationale, inline or file, just means no rationale.
# (add-decision, add-blocker and add-roadmap-evolution only.)

# Add/resolve blockers
node gsd-tools.cjs state add-blocker --text "..."
node gsd-tools.cjs state add-blocker --text-file path
node gsd-tools.cjs state resolve-blocker --text "..."

# Record session continuity (at least one of --stopped-at / --resume-file is required).
# --session also writes .planning/sessions/<session_id>.json beside the STATE.md ## Session block;
# --role / --role-id label the session (role_id is the ASCII slug the CLI derives).
node gsd-tools.cjs state record-session --stopped-at "..." [--resume-file path] [--session ID] [--role TEXT] [--role-id SLUG]

# Per-session pause (ADR-4962): the resumed session records "Session resumed, proceeding to <action>",
# repairs a legacy frontmatter-only `status: paused`, and removes only its own handoff.
node gsd-tools.cjs state session-resume [--session ID] [--role TEXT] [--role-id SLUG] [--action TEXT] [--handoff NAME] [--keep-handoff]

# Read-only: every handoff and session record under .planning/, who owns each, and whether this session is paused
node gsd-tools.cjs state sessions [--session ID] [--role TEXT] [--role-id SLUG]

# Phase start — update STATE.md Status/Last activity for a new phase. When some of the phase's plans
# already have summaries (a gap-closure re-entry), Current Plan and `Plan: N of M` start at the first
# plan still to run instead of 1, and a **Current focus:** value that wraps onto further lines is
# replaced whole. --plans, here and on planned-phase, takes one whole number (0 or more) once;
# anything else is a usage error that writes nothing. Phase number and name move together in every
# place that states them; when one cannot be written, nothing is, and the exit code is 1. Without
# --name, another phase gets its name from ROADMAP.md.
node gsd-tools.cjs state begin-phase --phase N --name SLUG --plans COUNT

# Agent-discoverable blocker signalling (used by discuss-phase / UI flows)
node gsd-tools.cjs state signal-waiting --type TYPE --question "..." --options "A|B" --phase P
node gsd-tools.cjs state signal-resume

# Reset STATE.md for a new milestone cycle (new-milestone workflow, step 5)
node gsd-tools.cjs state milestone-switch --milestone <version> --name <name>

# Append one bullet to STATE.md's Roadmap Evolution section (a repeat of the same entry is skipped)
node gsd-tools.cjs state add-roadmap-evolution --note <text> [--note-file <path>] [--phase <N>] [--action <verb>] [--after <N>] [--urgent]

# Record that a phase is planned and ready to execute (number and name move together, as above)
node gsd-tools.cjs state planned-phase --phase <N> --name <name> --plans <count>
```

`state milestone-switch` resets `milestone`, `milestone_name`, `status` (`planning`), `last_updated`, `last_activity` and the zeroed `progress` block in the frontmatter, and the four template lines (Phase, Plan, Status, Last activity) of `## Current Position`. Frontmatter keys STATE.md does not define, such as a custom `team_owner`, keep their lines unchanged, including full-line and inline comments, when the frontmatter is spliced (the usual case; only the reset keys are regenerated). When the splice cannot match the block key for key (a duplicate key), the frontmatter is rebuilt instead: the custom keys and their full-line comments are kept, inline comments are not, and comments inside a mapping nested more than three levels are not re-emitted. An unparseable frontmatter block is never rebuilt: the command refuses with `FRONTMATTER_UNPARSEABLE` and leaves STATE.md unchanged. A spliced frontmatter keeps the document's own key order and each kept key's raw text, so for a hand-edited STATE.md the frontmatter bytes can differ from a full rebuild; the reset keys and the classified curated keys behave as before. The reset rewrites only the first line outside a fenced block of `Phase`, `Plan`, `Status`, `Last activity` and `Progress` in `## Current Position`, together with the indented lines directly below it that wrap its value; those are not moved. An indented line that itself reads as `label:`, `**label:**` or a table row is not a wrap line: it is moved. Every other line, including a second `Status:` line and every other field the frontmatter sync reads (`Current Plan`, `Total Phases`, `Stopped At`, `Paused At`, ...), is moved, once and in its original order, to the top of `## Accumulated Context` (the section is created when it is missing) and listed in the JSON result under `moved_current_position_lines` as the operator wrote it; the key is absent when nothing moved. A moved line the frontmatter sync would still read as a field is written to the file as a list item (`- Status: ...`), so an old-milestone value cannot return to the frontmatter, and a fenced block left unclosed gets a closing delimiter. Blank lines outside a fenced block are not moved. `milestone complete` handles `## Current Position` the same way (#6174).

`state update`, `state patch` and `state record-session` take single-line values: a value containing a line break — CR, LF, U+2028 LINE SEPARATOR or U+2029 PARAGRAPH SEPARATOR, each of which starts a new line for the STATE.md readers — is refused with an error naming the field or flag, before anything is written.

`progress.percent` counts every phase of the milestone equally: a finished phase counts 1, an open phase counts its summarized plans divided by its plans, and the value stays at 99 or below until every phase is finished. A phase is finished when it is complete, or when it got more work after completion and its own verification report still says `passed`. A finished phase never loses its credit, so the value can stay at 100 while such a phase is open again; `state sync` then shows 99, because it recounts `completed_phases`. The stored completed count gives no credit when a phase folder or a counted ROADMAP mark exists; only without both does it decide. `state sync`, every command that rebuilds the frontmatter, `state update-progress` and `phase complete` use this one rule. The stored count of completed phases never falls on ordinary writes, but `state sync` recounts it from the disk and the ROADMAP, so `state sync` can lower the value. The exception on other writes: on a write that names one of the progress fields above, a stored completed count above the total just measured is replaced by the measured count, where that total is above 0. Any other write keeps the stored count, which then gives the percent no credit. A phase folder that cannot be listed leaves the stored counts and percent as they are, and `phase complete` names it in `warnings`. When the milestone's phases are all in its archive and the ROADMAP declares none, every write except `state sync` keeps the stored totals, counts and percent. A phase counts as completed when the disk or the ROADMAP marks it complete, once per phase and never more than the declared total; it adds no plan fraction of its own. A ROADMAP mark counts only for a phase that this milestone declares or has a folder for, so a shipped milestone's rows do not count; the declaration is a phase heading or a phase table with a `Name` column; a checklist bullet declares a phase only where the milestone has neither phase headings nor a phase table. A phase with more than one row naming it counts only when all of them are Complete; a plan row such as `1-01` never decides about its phase, neither alone nor beside other rows. `state update-progress` reports the `percent`, `completed`, `total` and `bar` that STATE.md holds after the write. Naming `Progress`, `Total Plans in Phase` or `Total Phases` with `state update` or `state patch` takes the totals from the disk scan and never lowers a completed counter. A percent given with `Progress` is held to 0-100, counts only when the body has that field, and stands only when the scan sees no phase folder, until the next command that composes the percent again; naming another field never writes the percent of the body line. A scan that finds no plan files takes `progress.total_plans` to 0. Except with `state sync`, the stored total stays when the milestone's phases are in its archive, when there is no phases folder, or when the phase counts are withheld. `progress.total_plans` comes from the disk scan or the stored value, never from the body line `Total Plans in Phase` or from `state planned-phase --plans`. `state update` lists under `preserved` the fields that kept their earlier value although the write derived another one, and under `also_updated` (present only when not empty) the other fields the write changed.

`state patch` lists the fields it wrote under `updated` and those it did not under `failed`; when `failed` is not empty, `reasons` maps each failed field to why (for example a body-derived frontmatter key such as `stopped_at` names the body field to patch instead, #6506).

**`state advance-plan`: what it reports (#7460).** The output names `previous_plan` (what STATE.md said), `current_plan` and `total_plans` (what the plan files say), and `previous_total` when the total was different. `advanced` is `true` only when the position moved forward. Otherwise `reason` says why, with exit code 0:

| `reason` | Meaning | STATE.md |
|---|---|---|
| `last_plan` | every plan has a completion record | the last position, `Status: Phase complete — ready for verification` |
| `plans_outstanding` | STATE.md claimed the last plan, but `outstanding_plans` are open | position corrected |
| `position_corrected` | the position was ahead of the files, or only the total was wrong | position corrected |
| `position_unchanged` | the position is right already, no plan was finished since | not written, unless `Status` was outdated or a line was empty |
| `plan_blocked` | the current plan ended blocked | not written |
| `no_plans` | the phase has no folder or no plan files | not written |
| `no_phase` | STATE.md names no phase | not written |
| `ambiguous_phase_directory` | more than one folder matches the phase; `phase_candidates` lists them | not written |
| `plan_scan_incomplete` | `phases/`, the folder or its `plans/` cannot be listed | not written |
| `plan_position_unreadable` | no line holds a plan position; `suggested` has the lines to insert | not written |
| `ambiguous_position_phase` | Current Position has more than one `Phase:` line | not written |

The command reads the position above the first `##` heading and in Current Position, and elsewhere only when neither place has a line for the current plan. A total that stands only elsewhere makes the position readable, nothing more. The command writes one line per label in each of these two places. For `Current Plan` with its total, `Status` and `Last Activity` it also writes the line of STATE.md that is read first for that label, when that line stands above Current Position or neither place has the field. A `Plan:` line elsewhere is left alone. A file without a Current Position section is read as a whole. `Status` is replaced only when it is empty or holds one of the standard texts; your own text stays, and `Paused` stays until a finished plan moves the position forward (with `plans_outstanding` it stays too).

After each call that found a position, the command compares the frontmatter with these lines and with the position. When `current_plan`, `status` or `last_activity` says something else, for example because a line in another section is read first, the output lists the key in `skipped`, as `{ "field": "status", "reason": "frontmatter_differs" }`, with a warning on stderr. An empty or unknown `Status`, or a `Last Activity` line without a date, is not compared. If the result cannot be read back from STATE.md, the command exits 1 and leaves the file unchanged.

**Field commands: what they check and report (#7459).** `state update`, `state patch` and `state update-progress` read the file again before they save it, and report from what it holds.

- A field STATE.md does not have is not written: `updated: false` or `failed` with a reason, exit code 0. A field that is there but whose new value would not be found by the readers afterwards is refused: the reason is on stderr, the exit code is 1 and STATE.md is unchanged. Examples are a field below a code fence that is never closed, a line whose value another line overrides (`**Status**: x` beside `Status: y` in the same section, or `Phase: 2` below `Current Phase: 1`), and a `**Progress**: x` line. Values are compared by meaning: `01` and `1` are one phase, `Executing Phase 1` and `In progress` one status. A line without a value, or a `Phase` line without a phase number (`Phase: Not started`), conflicts with nothing. Its frontmatter key then becomes what every state write makes of such a file, in any spelling of the line. Mostly an emptied line removes its key, also when another line has a value: `Current Phase` emptied beside `Phase: 2 of 2 (Two)` removes `current_phase`. What stays is described below.
- A label with the colon outside the bold (`**Status**: x`) is not read by the other commands. `state update` and `state patch` write such a line and set the frontmatter key themselves. When a line of the same field also stands under another heading, such as an archive, the next `state sync` that writes takes that one again.
- Naming a field also corrects its frontmatter key when an earlier version left it outdated, even if the line already has the given text; the corrected keys are in `also_updated` or `updated`. Where no such line has a value, an empty `Status`, `Last Activity` or `Total Phases` keeps the stored key, and so does an empty `Current Phase Name` while the phase stays. For `Last Activity` that is the date; a description that stood on the line is removed. When a `Phase` line changes the phase, the name is what the lines now say, or it is removed. `Current Phase` changes only the number; its name has the field `Current Phase Name`. A name that only the frontmatter holds stays while the phase does; a description that only the frontmatter holds stays. While the file has a `Paused At:` line, any changed line can make the status `paused`.
- `Progress` is counted from the phases on disk. When a given percent differs from the measured one, the field is reported as not updated, and the reason names the measured percent. A percent equal to it is reported as updated.
- A line in a closed code fence is an example: the frontmatter and `state update-progress` never take a field from it.
- `preserved` names a body field when STATE.md has that line, otherwise the frontmatter key (`current_phase_name`).
- `state update-progress` counts plans and summaries while it holds the lock, so a summary added by another command just before is counted.

A milestone heading in ROADMAP.md that has only a placeholder for a name (`v3.0.0 milestone (ACTIVE)`, `v3.0.0 [Name]`) no longer replaces the stored `milestone_name`. Without a stored name the key is not written. `init progress`, `progress json` and `stats json` read the name from ROADMAP.md, so they give `null` for such a heading, also when STATE.md holds a name. A placeholder that an earlier version already stored is replaced as soon as the heading has a real name.

**Section commands: what they change and report (#7458).** `state add-decision`, `state add-blocker`, `state resolve-blocker`, `state add-roadmap-evolution`, `state record-metric` and `state record-session` each declare the one section they are about, and the write is checked before it is saved.

- `updated` lists what changed on disk. A section is named by its heading as the file has it (`Concerns`, `Decisions Made`); `record-session` lists field names. As for the other state commands, frontmatter values that the same write refreshed (`status`, `progress.percent`) are listed too, except `last_updated` and a key that the frontmatter did not have before (a new `gsd_state_version` is listed).
- `skipped` is present when something was asked for and left alone, as `{ "field", "reason" }` rows: `duplicate` (`add-roadmap-evolution`, the entry is already there), `no_match` and `no_section` (`resolve-blocker`), and the `record-session` reasons described below. The exit code is 0, and `added`, `resolved`, `recorded` and `reason` keep their meaning.
- A write that would change anything outside its section, or whose entry no reader would find, is refused: the reason is on stderr, the exit code is 1 and STATE.md is unchanged. Examples are an entry text with a `## Heading` line, with a line such as `**Status:** Completed` or `**Plan:** 2 of 2` that the frontmatter or another command would then read, or that the next field command would write to, or with a code fence that is never closed, and a section that itself ends inside an unclosed fence. The frontmatter and `Progress` values that every state write refreshes do not count as a change outside the section.
- `add-decision`, `add-blocker` and `add-roadmap-evolution` remove a placeholder such as `None yet.` or `No decisions yet.` only when it is a paragraph of its own in a section without entries. The same words inside a sentence stay, and so does every other line.
- `resolve-blocker` removes each list entry whose first line contains the text (any case; `-`, `*` or `+` bullets; a bullet pasted in front of the text is ignored), together with the lines that continue it: the indented ones, and those directly below it. When no entry is left, it adds the line `None`, unless a line such as `N/A` already says so; other text in the section stays, including an unindented code fence, comment or block quote, and lines that follow the entry after a blank line and are not indented. When a text over several lines is added, its later, unindented lines are stored after a blank line, so they stay too.
- `record-metric` adds its row to the `Plan | Duration | Tasks | Files` table and keeps the text below the table. A `|` or `\` in a value is escaped with a backslash, and a line break becomes a space.

`state record-session` lists the fields it wrote under `updated`, and under `replacedRecord` any Stopped At / Resume File value the write displaced (the `None` placeholder is not a record). In the session section, a line inside a fenced code block is an example: no session writer (`record-session`, `state update`/`patch` of a session field, `phase complete`) changes it, and neither the frontmatter sync nor `state-snapshot` reads it as a field. A field whose current value continues onto the next line is left unchanged, because a single-line write would orphan the rest (a line directly below shaped `words: text` counts as a continuation unless its label is bold or one STATE.md defines, such as `Resume file` or `Status`, since a wrapped sentence can take that shape): it is listed under `skipped` as `{ "field", "reason": "wrapped_value", "continuation" }` with a warning on stderr (the continuation is echoed up to 200 characters, then `…`), and when every field to update was skipped the call reports `"recorded": false`. With no session heading, Last session, Last Date and Resume file are not written in place — `state-snapshot` reads them from a session section only — and the call appends a `## Session` section (reported as `"created": true`, which an insert into an existing section is not) holding the new Last session and Stopped at, and the passed Resume file or else the body's existing one rather than `None` (a Stopped at skipped as wrapped carries its existing value); a carried value holding U+2028/U+2029 is left out and listed as `{ "field", "reason": "line_separator" }`, and when the document ends inside an unclosed code fence nothing is appended (it would land inside the fence) and each field the call writes (Last session, and Stopped at or Resume file when passed) that was not written in place or skipped for another reason is listed with `"reason": "unclosed_fence"`. `state record-session`, `state update` and `state patch` write a session field (Stopped At, Paused At, Resume File, Last session, Last Date) inside the session section — not a fenced example there, and not a copy in another section such as `## Session Continuity Archive` — which is where the frontmatter sync and `state-snapshot` read it. `record-session` inserts a field the section lacks; `state update` and `state patch` report it updated, and a document whose session section lacks the field, or that has no session section, reports it not found and is left unchanged. `state patch`, like `state update`, reports a field that already holds the requested value as updated. `state update` and `state patch` replace a field's first line only and do not check for a wrapped value, so a continuation line below it stays in place: fold a wrapped value onto one line before updating it with them.

**Per-session pause (ADR-4962).** A session is paused when a handoff file that belongs to it exists under `.planning/`. The handoff filename grammar is owned by `src/session-store.cts`: `HANDOFF.latest.<role_id>.json` (one slot per role, with `.continue-here.latest.<role_id>.md`), `HANDOFF.<session_id>.json` (a session without a role), `HANDOFF.claimed.<role_id>.<session_id>.json` (a resume in progress), and the legacy `HANDOFF.json` + `.continue-here.md`, which stays resumable. A keyed file is owned by its filename; the legacy file is owned by any session unless its body names a different role. The session id comes from `--session`, else the first set of `GSD_SESSION_KEY`, `CODEX_THREAD_ID`, `CLAUDE_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `OPENCODE_SESSION_ID`, `GEMINI_SESSION_ID`, `CURSOR_SESSION_ID`, `WINDSURF_SESSION_ID` (the workstream store's own list in its own order, minus the terminal-identity keys, so one session never gets two ids); a terminal, tmux or TTY identity is never used, so with none of these set `session_id` is `null` and `session-resume` writes and deletes nothing.

**Readers of the pause marker (#6797).** Three surfaces read the handoff files and agree with the store: the **statusline** shows `paused` (`PAUSED` in the compact format) when the calling session owns a handoff and appends `⏸N` for the N readable handoffs other sessions hold, reading at most 64 handoff files per render (the files the calling session could own are read first, so the bound never hides its own handoff) and skipping oversized, invalid, symlinked or non-regular entries; with no handoff its output is unchanged. **`smart-entry`** (`/gsd-next`) routes to resume only when the calling session owns a handoff; with no session id a handoff owns nobody there, so the legacy STATE.md `paused_at` is then the only pause signal. **`gsd-health`** treats every name the grammar recognizes as a known `.planning/` file. A legacy `HANDOFF.json` names a role only through a `body.role_id` that is already a valid slug (`[a-z0-9]+(-[a-z0-9]+)*`, at most 80 characters); a free-text `role` is not read, so a file whose body names no valid role belongs to any session. The statusline cannot require the compiled CLI, so it carries an inline copy of the grammar, registered in `tests/fixtures/session-handoff-cases.json` and held to the store by `tests/session-handoff-parity.test.cjs` and the `handoff-grammar-readers-registered` text contract.

`state record-session --session S` also writes `.planning/sessions/S.json` (`session_id`, `role`, `role_id`, `stopped_at`, `last_session`, `resume_file`; a field the call does not pass keeps its earlier value) and adds `session_record: { written, path | reason }` to its output. Without `--session` the output and STATE.md are unchanged and no record is written, even when a runtime key is set. A `sessions/` directory or record path that is a symlink or not a regular file is not written through: the record is reported `written: false` with a `reason` and the STATE.md write stands.

`state session-resume` reports `{ session_id, role_id, recorded, status, handoff }`. `status` is `{ before, after, cleared }`, plus `reason` when nothing changed: a legacy frontmatter `status: paused` is repaired from the body `Status:` line only when no `Paused At:` line (or frontmatter `paused_at`) claims the pause. `handoff` is `{ removed, failed, refused? }`: `removed` lists the caller's own handoff and its `.continue-here` companion, `failed` any unlink that could not complete (for example `EBUSY` on Windows), and `refused` a `--handoff` name that is not a plain handoff file name. `--handoff NAME` adopts that one file instead, including another session's (a role-less session after `/clear` takes over its old session's file), except a `HANDOFF.claimed.*` file held by a different session, which is a resume in progress and is refused with `refused: "claimed by another session"`; `--keep-handoff` removes nothing. The legacy status repair does not depend on owning a handoff: any caller with a session id may clear a stuck frontmatter `paused`, since the value is project-wide and no shipped workflow clears it.

`state sessions` is read-only and reports `{ session_id, role_id, paused, handoffs, records, skipped }`: each handoff carries `kind`, `role_id`, `session_id`, `is_self` and `continue_here_path`; `skipped` lists files that were not read, each with a `reason` (`symlink`, `not a regular file`, `EFBIG` over 256 KiB, `invalid JSON`, `not a JSON object`, or the errno).

### State Prune

Move phase-tagged entries older than the last K phases out of `.planning/STATE.md` into `.planning/STATE-ARCHIVE.md`
(Decisions, Recently Completed, resolved Blockers and Performance Metrics rows at or below `current phase - K`):

```bash
node gsd-tools.cjs state prune [--keep-recent K] [--dry-run]
```

`K` is a whole number written in ASCII digits, default 3, at most 9007199254740991; leading zeros are allowed (`007`
is 7). `0` keeps no recent phase: everything tagged up to the current phase is archived. A missing, empty, repeated,
negative (`-0` too), signed, fractional, exponent, hex, whitespace-padded, non-ASCII-digit or larger value is refused
with a usage error (reason `usage`) before anything is read or written, and so is the `--keep-recent=K` form, which
is an unknown flag: pass the value as a separate argument. The exception is `-h` or `--help` in the value's place:
those are the global help flags, which print usage and exit 0 wherever they appear. The error echoes the refused value
up to 64 UTF-16 code units, then `…` and its length in code units (the message calls them characters). A cutoff of 0
or less returns `{ "pruned": false, "reason": ... }`; `--dry-run` reports what would move and writes nothing.

### State Snapshot

Structured parse of the full STATE.md:

```bash
node gsd-tools.cjs state-snapshot
```

Returns JSON with: current position, phase, plan, status, progress, last activity, decisions, blockers, paused-at, and session continuity.

`decisions` is a list of `{ phase, summary, rationale }` strings and `blockers` a list of strings. They are read from every matching section, in document order: level 2 or 3 headings `Decisions` or `Accumulated … Decisions` and `Decisions Made` at any level (decisions), and level 2 or 3 headings `Blockers`, `Blockers/Concerns` or `Concerns` (blockers), in any case. A section ends at the next level 1, 2 or 3 heading (a level 4 to 6 `Decisions Made` section also ends at a heading of its own level or higher); a blockers section also ends at a `Decisions Made` heading of any level. A deeper subheading that is none of the headings above (`####` under a `##` or `###` heading) does not end a section: what is under it belongs to the section, so a table under `## Blockers` and `####` gives `S010` when no blocker is read. Two headings also read on past a subheading that does end their section (`###` under `##`), up to the next heading of the same or a higher level as their own: `-`, `*` and `+` items under such a subheading of a level 2 `Blockers` section, and the rows of a table under a subheading of any depth of a `Decisions Made` section when it is the section's first table. Other content under a subheading that ends the section is ignored, and a subheading that is itself one of the headings above starts its own section. Entries under a `###` subheading of the other level 2 headings (`Decisions`, `Accumulated … Decisions`, `Blockers/Concerns`, `Concerns`) are not read and not reported. Headings are found as the writers find them; a fence that starts inside a comment still hides the headings after it.

An entry is a `-`, `*` or `+` list item. A following line that is not a list item, heading, table row or rule, or a numbered item that starts at 1 (`1.` or `1)`), belongs to it, as does an indented paragraph after a blank line. A list item that is indented deeper than the entry above it continues that entry (`- a` with `  - b` below it is one entry, `a b`). A placeholder item goes on only over an indented line right below it that is not a list item, and is then an entry. A decisions section may also hold table rows with at least three filled cells (phase, decision, rationale); the first three filled cells of a row count. A decision is written `[Phase N]: summary — rationale`; the label and the rationale are optional.

These are not entries: `None`, `None yet`, `None active`, `N/A`, `Nothing`, `No blockers`, `No blockers yet`, `No decisions` and `No decisions yet` (any case, with an optional period and surrounding `()`, `_` or `*`); the instructions that the STATE.md template and the GSD-2 importer put there; table rows made only of those, `-` or `—`; fenced examples; HTML comments that start a line, through the line that closes them; a line that is only `-->`; and a line that is only `<!--` when a `-->` follows later in the document. A comment inside a line is part of the entry or table cell, and an entry that is one comment is a placeholder; a `<!--` with no closing `-->` before the next heading is text. Lines end at LF or CRLF only.

`state validate` reports `S010` when a section holds other content that is not an entry and no entry of that kind was read.

### Smart Entry

Read-only situation classifier used by `/gsd-next`.

```bash
node gsd-tools.cjs smart-entry          # Human summary + recommended route
node gsd-tools.cjs smart-entry --json   # Machine-readable result for workflows
```

The JSON result contains `situation`, `recommended`, `summary`, `signals`, and ordered `actions[]`. Detection reads `.planning/STATE.md`, `ROADMAP.md`, latest verification/summary artifacts, and git status; it does not write files or dispatch commands.

---

## Phase Commands

Manage phases — directories, numbering, and roadmap sync.

```bash
# Find phase directory by number
# (--milestone: only that milestone's phases, see "find-phase --milestone" below)
node gsd-tools.cjs find-phase <phase> [--milestone <version>]

# Calculate next decimal phase number for insertions
# (bracket convention: canonical two-digit sub-phase, see below)
node gsd-tools.cjs phase next-decimal <phase>

# Append new phase to roadmap + create directory
node gsd-tools.cjs phase add <description>

# Insert decimal phase after existing
node gsd-tools.cjs phase insert <after> <description> [--sibling]
# add, add-batch and insert also write the phase's ROADMAP record (#5221): a checklist entry
# after the active checklist, else a progress-table row, else no readable record; the output's
# roadmap_entry says which ("checklist" | "progress_table" | "none")
# (#6506) beside a checklist entry they also add the phase's Progress table row and its execution-order
# entry; `progress_table` and `execution_order` each report "updated" or "not updated" (a milestone-grouped
# table that cannot name the milestone (see `phase complete` below), no Progress table names the current milestone or can be taken for the shared one, no table,
# an order line that is not a plain id list); the new row is indented like the row
# above it, and padded to the cell widths when the table is column-aligned

# Remove phase, renumber subsequent
# (bracket convention: also reports roadmap_lines_rewritten and
# references_left_untouched, see below)
# (#6643) A directory rename that would collide refuses the removal before anything is deleted.
# Under milestone-prefixed ids, removing `3-01` renumbers nothing.
# The removed phase's row is deleted, but not another milestone's row with the same number. When two rows match and the
# removed phase's row cannot be told apart, no Progress row is deleted or renumbered, and a warning says so
# (plan references such as `04-01` inside a row are still updated).
# Otherwise every row after the removed phase is renumbered with the headings, keeping its spelling, except the rows of
# another milestone that has its own row for the removed number. Word-prefixed (`Phase 4: D`), letter-suffixed (`4A`),
# multi-segment (`4.1.2`), `4) Name` and `4-name` cells are not renumbered.
# (#7521) Without `--force` it also refuses when the phase folder or any folder below it holds a `.md` file with "summary" in its
# name, in any case, or `plans` is a file or a link that leads nowhere. With or without `--force` it refuses
# when .planning/phases, the phase folder or any folder below it cannot be listed, .planning/phases is a dead link, the phase
# folder or a phase it would renumber is a link, ROADMAP.md or STATE.md is not a regular file, the planning or STATE.md lock
# stays busy, a folder or file it would have to change or read denies access, or an earlier removal did not finish
# (.planning/.removing-*). A step that fails is undone. The phase folder is renamed aside first and deleted last; when it
# stays, the command still exits 0, with `directory_left_behind`.
node gsd-tools.cjs phase remove <phase> [--force]

# Mark phase complete, update state + roadmap
# Also emits advisory `warnings[]` when a phase SUMMARY references a file that
# is not on disk — see "Phase SUMMARY artifact check" below.
# (#6643) A phase with no Progress table row gets one. This covers an insert from before #6506 and a hand-edited ROADMAP.md.
# The row goes in phase order, in the table's own id spelling. Phase id order follows the project's convention:
# `3-02` sits between `3-01` and `4-01` under milestone-prefixed; `3` sits before `3A`; `2` sits before `2FA`.
# The name comes from the phase's checklist entry. Without one it comes from the `### Phase N:` heading (tags such as
# `(INSERTED)` removed), else from the directory slug.
# The row holds the plan count (under `Plans Complete`, or `Plans` when there is no `Plans Complete`), `Complete` and
# today's date. In a column-aligned table it is padded to the cell widths, and a long name widens its column.
# A row is added only to a table under a Progress heading, or to a table with `Phase`, a plans column and `Status`.
# `progress_table` is "updated" then.
#
# Milestones. In a table with a `Milestone` column, the current milestone comes from the ROADMAP.md section, else from
# `milestone:` in STATE.md. The new row names it. A row of the phase that names a different version is not matched or written.
# A version is `v`, digits and dots, and any suffix (`v3.0`, `v4.1b`, `v8.0-A`, `v1.0-rc.1.2`). It may be linked, bold,
# backticked or beside a name. A number without `v` counts only as the whole cell (`3.0`). HTML tags and link urls are not read.
# A range (`v3.0-v5.0`, `v3-4`, `v3.0 - 4.0`) covers the milestones at and between its ends.
# `v4` equals `v4.0` only when neither has a suffix. `v1.0-2024.1` and `v1.0-2024.2` are different milestones.
# Every other cell counts as the phase's row: empty, `-`, `Core`, `M4`, `4.5 weeks`, `12.5%`, `3.0 Core`, or the current
# number with a suffix on one side only. When one row names the current milestone and another names none, the first wins.
# When the current milestone is unknown and two rows match, neither is written and `warnings[]` says so.
# A phase belongs to the current milestone only through its own checklist entry or heading there, not a prose mention.
# A row outside every milestone section is updated only when the table has a `Milestone` column and exactly one row of
# the phase names the current milestone. Otherwise it is left as written.
# A new row copies a neighbour's milestone spelling only when the progress percent reads it as the current milestone.
#
# Reporting. `progress_table` is "not updated", with a warning, when a row was left unwritten and does not already record
# the completion, when a current-milestone row is too short for every cell, when no Progress table names the current
# milestone or can be taken for the shared one, or when the table cannot take a row
# (no plans column, milestone-grouped without a usable current milestone, `Phase` not first, or malformed).
# `progress_table` is absent when there is nothing to report.
#
# Cells. The writers (`phase complete`, `roadmap update-plan-progress`) write a row spelled `N`, `N.` or `N:`, each with an
# optional name. They do not write `Phase N`, `Phase N.` or `Phase N:` (#4247/#4947).
# The readers count those, and also read a leading number: `3) C`, `3-setup` and `3-01. C` are phase `3`.
# A digit-led custom id such as `2FA` is read as itself when `phase_naming` is `custom` or a `Phase 2FA` heading declares it.
# `phase complete` adds no second row beside a row the readers count. It reports that row instead.
#
# Plan coverage. The command refuses, and writes nothing, while a plan has no completion record: no SUMMARY, or one
# with `status: blocked` (a `halted` SUMMARY is a record). Run the plan again, or retire it with `status: superseded`
# in its PLAN frontmatter.
node gsd-tools.cjs phase complete <phase>

# Evaluate HUMAN-UAT results for a phase (markdown-aware; ignores false-positive contexts)
# Returns JSON: { passed, uat_files[], verification_files[], checks[], blockers[], policy }
# Exit 0 when passed, 1 when not (#5170); a phase it cannot read is error() with empty stdout
node gsd-tools.cjs phase uat-passed <phase> [--require-verification]

# Index plans with waves and status (the output is always JSON; --json is accepted and changes nothing)
node gsd-tools.cjs phase-plan-index <phase> [--json]

# List phases with filtering
node gsd-tools.cjs phases list [--type planned|executed|all] [--phase N] [--include-archived]

# Archive every current phase directory into milestones/<label>-phases/ (label: `--archive-version` when given, else the current milestone version, else `archived-<date>`; `new-milestone` passes the outgoing version) —
# used by /gsd-new-milestone before roadmapping the next cycle.
# --force skips the uncommitted-changes check only; nothing is deleted.
node gsd-tools.cjs phases clear [--confirm] [--force] [--archive-version <version>]
```

| Command | What it does |
|---|---|
| `phase add <description> [--id <custom-id>]` | `--id` names the new phase's id, on a project with `phase_naming: "custom"` only. |
| `phase add-batch <description>... [--descriptions <json-array>]` | Appends several phases in one write. Every description is checked before anything is written. Takes words or `--descriptions`, not both. |
| `phase complete <phase> [--phase <N>]` | As above. The phase is a word or `--phase`. |
| `phase list-plans <phase> [--phase <N>]` | `phase`, `phase_dir`, `plan_count`, `has_plans` and the plan file paths. |
| `phase mvp-mode <phase> [--cli-flag]` | Whether MVP mode is on for the phase, and why: `--cli-flag`, then `**Mode:** mvp` in the ROADMAP section, then config `mvp_mode`. |
| `phase tdd-applicable <plan-file> [--cli-flag]` | Whether the TDD gate applies to the plan: `--cli-flag`, then `type: tdd` frontmatter, then a task with `tdd="true"`, then `workflow.tdd_mode`. |
| `phase uat-passed <phase> [--require-verification] [--uat-only]` | `--require-verification` also demands a passed verification report; `--uat-only` judges the UAT files alone. Passing both is refused. |

### Bracket phase ids (`phase remove`, `phase next-decimal`)

When `phase_id_convention` is `"bracket"` (see [CONFIGURATION.md](CONFIGURATION.md)),
these commands work on the active milestone's `[CODE.MM] NN` identities:

- `phase next-decimal <phase>` inventories every spelling the readers accept
  for that parent, on disk and in `ROADMAP.md` (bracket and legacy directories,
  headings, checklist rows), and returns the next sub-phase in canonical
  two-digit form (`02.03`, not `2.3`). The legacy `999` backlog parent keeps
  its upstream spelling.
- `phase remove <phase>` accepts a bare number (`2`, `02`), a qualified id
  (`CK.02-02`, `CK.02-01.01`) or the display form (`[CK.02] 02`). A qualified
  directory name with a slug (`CK.02-02-two`) is accepted only when the slug
  exactly matches the selected directory. It deletes
  the phase, renumbers the milestone's later phases and sub-phases on disk and
  in `ROADMAP.md` from one mapping, and leaves shipped and archived history
  byte-identical. It refuses, before anything is deleted or renamed, in the
  cases listed below.

`phase remove` refuses, with nothing changed, when:

- `.planning/phases`, the phase folder or any folder below it cannot be listed
  (also with `--force`): restore access, then retry;
- the phase folder is a link (also with `--force`): remove the link by hand,
  then retry;
- something it would change cannot be changed, or `ROADMAP.md` or `STATE.md`
  cannot be read (also with `--force`): a non-empty folder under the phase
  folder, a phase folder it would renumber that holds a file it would rename,
  `.planning/phases` or `.planning`; restore access, then retry;
- `ROADMAP.md` or `STATE.md` is not a regular file (a link to one is), or the
  phase folder cannot be renamed (also with `--force`);
- `.planning/phases` is a link that leads nowhere, or the planning lock or the
  `STATE.md` lock cannot be taken (also with `--force`): another process holds
  it, or the planning lock cannot be read or created, which its message says;
- a `.removing-*` entry is in `.planning/` or `.planning/phases` (also with
  `--force`): an earlier removal did not finish, so later phases may already
  carry new numbers. The message tells the case from the files; see below;
- a later phase folder that the removal would renumber is a link (also with
  `--force`): move the folder it points to into its place, or remove the link by
  hand, then retry;
- `ROADMAP.md` or `.planning/phases` was modified after the command started, or
  carries a time in the future (also with `--force`); see below;
- without `--force`, the phase folder or any folder below it holds a summary, or
  `plans` is a file or a link that leads nowhere. For this check a summary is
  any `.md` name with "summary" in it, in any case, so a plan whose slug says
  "summary" needs `--force` too. What counts as a finished plan is not changed,
  and the message calls only those executed plans: the other files it names as
  ones that may record finished work;
- a qualified argument carries a slug that does not exactly match the
  directory for its phase number;
- the target has neither a directory nor a live heading or checklist row in the
  active milestone window, or the argument names a `.00` sub-phase;
- the phase is outside the active milestone, has executed plans (without
  `--force`) or live sub-phases, or resolves only to legacy-spelled artifacts;
- a pipe-table row keyed by the removed id would survive outside the
  milestone's own Progress tables: a shared Progress table the rewrite cannot
  attribute, or any other phase-keyed table (for example a Requirements
  Traceability table) under a heading of any level. A Progress-table row is
  one whose nearest heading is a Progress-titled heading, a phase heading or
  the milestone heading itself;
- a phase id in the active milestone, such as `02a`, is one the bracket grammar
  cannot represent and the removal would renumber it;
- the `STATE.md` current phase (frontmatter `current_phase`, the
  `Current Phase` field, or the Current Position `Phase:` line, read in that
  order) is the removed phase or a phase the removal renumbers, that is, the
  target is the current phase or any phase before it. Bracket `phase remove` deletes only phases after the current phase, because
  it does not rewrite the current-phase fields. To remove such a phase, point
  the current phase at a phase before the target, or, when there is none,
  clear the current-phase fields, then retry. A current phase qualified with
  another milestone (`[CK.01] 02`) does not count.

What the refusal over an unfinished removal, and `W034`, say. Before the first
rename, `phase remove` writes `.planning/.removing-record.json`: the phase's
number and title, the planned folder renames, and a hash of `ROADMAP.md` as it
was. Just before `ROADMAP.md` is written it
adds the hash of the new text, and after `STATE.md` it marks the removal as
written. A record is read only when it is a regular file of at most 1 MiB and
every folder name in it is one plain path segment with no control character.

The text is facts, then fixed closing sentences. It gives no
steps to undo or repeat the removal. Each fact is given only when it is known:

- which phase was being removed (quoted and cut short);
- whether `ROADMAP.md` is the text from before, the text the removal wrote,
  neither, or whether that cannot be told (no readable record, an unreadable
  `ROADMAP.md`, or a record marked written while the old text is there). A
  removal that does not change `ROADMAP.md`, because it has no entry there, says
  that once it is marked written;
- the folders that carry new numbers now, as now (was old), at most five and a
  count of the rest;
- that `.removing-ROADMAP.md` holds the `ROADMAP.md` from before, or is a changed
  copy when its text is not the recorded one (with no readable record, only that
  it is the copy). `ROADMAP.md` and the copy are read only as regular files of at
  most 16 MiB, `ROADMAP.md` also through a link; anything else cannot be read;
- where each set-aside folder is, that it may hold the only copy of the phase's
  files, and, when it is a link, that it is a link. The folder is not read.

The closing sentences are: "Do not run `phase remove` again yet: a number may
name another phase now. Compare the folders in phases/ and the count in STATE.md
with ROADMAP.md and make them agree. Look into any set-aside folder and move out
what you need before you delete it. Then delete the `.removing-` entries in
".planning/" and ".planning/phases/", and nothing else." The two folders named
are those of the planning folder the removal worked in, so in a workstream they
are `.planning/workstreams/<name>/` and its `phases/`.

Order of a `phase remove` (every convention):

1. The planning lock (`.planning/.lock`), then the `STATE.md` lock, are taken and
   held through steps 2 to 4, so the checks above and the changes see the same
   files. A lock that another process keeps is a refusal with nothing changed.
2. The record and then a copy of `ROADMAP.md`
   (`.planning/.removing-ROADMAP.md`) are written, and the phase folder is renamed
   to `.planning/.removing-<folder>`, or to the same name inside
   `.planning/phases` when `.planning` cannot take it. A phase with no folder gets
   an empty `.planning/.removing-phase-<N>`. A `.removing-` name says the removal
   is not finished.
3. Later phases are renumbered, then `ROADMAP.md` and `STATE.md` are written. A
   step that fails is undone: `ROADMAP.md` gets its old content and mode back
   (a linked `ROADMAP.md` gets its link back), renamed folders and files get
   their old names, and the phase folder gets its name back. A `ROADMAP.md` that
   another writer changed is left alone. Only when the undo fails does the
   command stop part way. Its message names what is still renamed and where the
   phase folder is.
4. The record is marked written, the folder is renamed to
   `.removed-<folder>-<8 hex digits>`, a finished name that blocks nothing, and
   then the copy and the record are deleted, the record as the last file. After
   that only the time of `.planning/phases` is set (see below). The record stays
   while the copy does, and both stay while the
   folder keeps its `.removing-` name; the warning then names them, and so does
   `directory_left_behind`, as `kept`.
5. The locks are released and that folder is deleted. The phase is removed
   either way: when the folder stays, the command exits 0, warns on stderr, and
   adds `directory_left_behind` to the JSON, with `path`, `git_ignored` and one
   of two more fields. `code` says the delete failed; the folder is then added to
   the repository's local `info/exclude`, so it is not committed with
   `.planning/`. `reason: "summary_written_after_check"` says a summary appeared
   in the folder, or was rewritten there, after the check, so it was not deleted and not excluded.
   `git_ignored` is what `git check-ignore` answers for the folder. Move what you
   need out of it, then delete it by hand. A `.removing-ROADMAP.md`, or a record,
   that cannot be deleted is reported the same way, as `roadmap_copy_left_behind`
   with `path`, `code` and `git_ignored` (and `record` when the copy keeps the
   record too), and `phase remove` refuses while it is there.

Under the lock, `phase remove` refuses, changing nothing, when `ROADMAP.md` or
the `.planning/phases` folder was modified after the command started: another
command changed the phases after this one was started, so a number may name
another phase than it did. Check `ROADMAP.md`, then run it again if the phase is
still to be removed. The start is that of the `gsd-tools` process, or, for a
caller in a running process, the moment of the call; a change up to 16 ms after
the start counts as before it, because Node's clock can lag a file's time by that
much. As its last change under the locks, a removal gives `.planning/phases`
(without that folder, or when its time cannot be set, `ROADMAP.md`) the time of
then, so a command started before that is refused. A command started later is a
new request: it is run against the numbers as they are then, so
`phase remove 5 && phase remove 4` removes both.

Where this can miss, or refuse more:

- The limit is the release of the locks, not the end of the command: the delete of
  the set-aside folder comes after the release and can take seconds. A process
  also counts as started a short while after it was spawned. So from shortly
  before the first command releases its locks (about 50 ms and the 16 ms above,
  more on a busy machine) a second command counts as a new request.
- A file system that keeps coarse file times (1 to 2 s) can miss a change.
- A file time on a whole second is compared with the start cut to that second,
  so on such a file system two commands in a row can be refused; run the second
  one again.
- A removal that can set neither time (another user owns both) succeeds all the
  same, and a command started in its last moments is not refused.
- A time more than 16 ms in the future, from another machine's clock for example, is refused
  with the file and its time: check that no other command is running, then save
  the file again (for the folder, create a file in it and delete it).

One more limit is accepted: once the folder has its `.removed-` name the removal is
complete, even if the command is killed before it reports, so running the same
command again removes the phase that now has that number.

A command that was killed leaves its `.removing-` entries, and `phase remove`
refuses until they are gone. git does not ignore them (the record, the copy, the
set-aside folder), so do not commit them: a `gsd-tools commit` without `--files`
stages all of `.planning/`. When the folder could not be renamed to its finished
name and could not be deleted, it keeps the `.removing-` name and blocks in the
same way. `validate health` reports what is left as `W034`; nothing repairs it
automatically. `ROADMAP.md` and `STATE.md` that were links are regular files after a
removal that succeeds, and the files they pointed to are not changed.

Known limits of bracket `phase remove`, which it neither rewrites nor refuses:

- A checklist row for the removed id outside the active milestone window (a
  stale copy elsewhere in `ROADMAP.md`) is kept as written and is not
  reported.
- The dash form is matched case-sensitively: `CK.02-03` is renumbered and
  reported, `ck.02-03` is neither.
- Paths are recognized only with forward slashes. A plan or summary filename
  after a backslash (`phases\CK.02-03-three\03-01-PLAN.md`) is renumbered as
  a bare artifact reference, where the forward-slash form is left alone.
- An on-disk `CK.MM-NNa` directory with no `ROADMAP.md` line is not checked;
  the unrepresentable-id refusal reads `ROADMAP.md` only.

The bracket `phase remove` JSON output adds two fields:

| Field | Meaning |
|---|---|
| `roadmap_lines_rewritten` | Number of `ROADMAP.md` edits: the deleted phase section counts once, plus each deleted owned line (checklist row, Progress row) and each line whose references were renumbered. |
| `references_left_untouched` | Line numbers, in the written `ROADMAP.md`, of live lines in the active milestone that still mention the removed id or a pre-renumber id in any spelling (for example prose such as `Phase 03`). Review these by hand. Empty when nothing was left. |

### Milestone-scoped phase listing (`phases list`)

The bare `phases list` (no `--phase`, no `--include-archived`) is scoped to the
current milestone's `ROADMAP.md` window **and** filtered through the canonical
sentinel predicate: `999.*` backlog directories and `0-*` pre-milestone
directories are not listed as current-milestone phases. `--phase <N>` (a direct
lookup) and `--include-archived` (an archive listing) are deliberately **not**
scoped or sentinel-filtered — they answer "does this phase exist" and "what has
ever existed here," not "what belongs to this milestone," so they still see
sentinel and out-of-window directories.

### `phases clear` and sentinel directories

`phases clear` moves every phase directory under `.planning/phases/` except
sentinels into `milestones/<label>-phases/` (`--archive-version` when given, else the current milestone version, else `archived-<date>`); it never deletes. `--force`
skips only the uncommitted-changes check, and those edits are archived with the
directory. It excludes both `999.*` (backlog) and `0-*` (pre-milestone)
directories via the same canonical sentinel predicate `phases list` uses —
previously its own regex excluded `999` but not `0`, so a `0-*` directory was
archived with the rest.

### Which directory `find-phase` names

`find-phase` answers from the phase locator's resolver, the same one the `init`
phase verbs and the other phase-reading commands use (ADR-7241):

| What the reference matches | `found` | `directory` | Notes |
|---|---|---|---|
| One directory in the active `phases/` | `true` | that directory | Wins over any archive. |
| Several directories in the active `phases/` | `false` | `null` | `ambiguous_matches` lists the directory names. |
| No active directory; one archived directory | `true` | the archived directory | `milestones/v<version>-phases/` and `milestones/ws-*/phases/` archives are both searched. `found` means a directory exists, so an archived phase that the current ROADMAP also lists is found here, while the `init` verbs read it as not yet created. |
| No active directory; several archived directories | `false` | `null` | `ambiguous_matches` lists their project-relative paths. No archive is preferred; name one with `--milestone`. |
| A reference with another project's code (`OTHER-01` when `project_code` is `PROJ`) | `false` unless a directory names `OTHER-01` exactly | `null` | Never falls back to the bare number. |

When `found` is `false`, `searched_directories` lists the phase directories the
lookup covered.

### `find-phase --milestone` (one milestone's phases)

After `--reset-phase-numbers` several milestones reuse the same numbers, so a
lookup without a milestone can be ambiguous, or can name another milestone's
phase.

`--milestone <version>` (or `--milestone=<version>`, written `1.0` or `v1.0`)
searches only that milestone's phases:

- its archive, `milestones/v<version>-phases/` (a `ws-*` workstream archive
  carries no version, so it matches no named milestone);
- the active `phases/`, only when `<version>` is the current milestone (the one
  `STATE.md` / `ROADMAP.md` name). When no current milestone can be read, the
  active phases are not searched.

`ambiguous_matches` and `searched_directories` cover that scope only; a scope
with no directory on disk searches nothing and answers `found: false` with
`searched_directories: []`. A value that is not a milestone version (no leading
digit after the optional `v`, a path separator, whitespace), an empty value, or
`--milestone` given twice, or `--milestone` with no phase before it, is a
`usage` error and nothing is searched. Other
tokens after the phase are ignored, with or without the flag, as before.
`/gsd-audit-milestone` resolves each phase with `--milestone "v${VERSION#v}"`.

### `find-phase` plan/summary counts (live vs physical)

`find-phase`'s JSON carries the existing `plans[]` / `summaries[]` arrays
**unchanged**, plus three additive scalar fields:

| Field | Set | Answers |
|---|---|---|
| `plan_count` | live — `status: superseded` plans excluded | "how much outstanding work is left in this phase?" (same set as `plans[]`) |
| `summary_count` | SUMMARY files on disk | "how many SUMMARY files are in this phase?" (same set as `summaries[]`) |
| `plan_count_all` | physical — every canonically-named plan file on disk, superseded included | "what has the planner actually written to disk?" |

Naming mirrors `roadmap analyze`'s existing `plan_count`/`summary_count`, and the
`_all` suffix echoes the underlying `scanPhasePlans` field it is drawn from.
**Pick by the question you're asking, not by which number looks bigger:** a
phase where every plan is `status: superseded` correctly reports `plan_count: 0`
— that is a real "nothing outstanding" answer, not a bug — while
`plan_count_all` still reports the physical count, so a check for "did the
planner produce anything at all" doesn't misread a fully-superseded phase as
untouched.

When the phase can't be resolved, all three fields are `null`, not `0` — a
fabricated `0` would read identically to a genuinely empty phase.

`summaries[]` and `summary_count` are files on disk, not completion records: a
`status: blocked` SUMMARY is listed, and so may one left by a retired plan. To ask
whether a phase's plans are done, read `phase-plan-index`'s `completion`.

### `phase-plan-index`: `completion` and `open_plans`

`completion` is what `phase complete` would say about the phase's plans, taken from
the same plan set (every live plan, including names this index does not schedule,
such as a bare `PLAN.md` beside none that are canonical):

| `completion` | Meaning |
|--------------|---------|
| `complete` | every live plan has a completion record (a SUMMARY that is not `status: blocked`) |
| `incomplete` | at least one has none; `open_plans` lists their file names |
| `no_plans` | the phase has no live plan: none at all, or all `status: superseded` |

Both fields are absent from an `error` payload, and when the nested `plans/`
directory cannot be listed. Read an absent or other value as unknown. `incomplete`
(plan ids, scheduled plans only) keeps its meaning. A `depends_on` cycle is an
error while a plan is open; in a phase that is `complete` it is reported in
`warning`, every `blocked_by` is `[]` and the command exits 0.

A nested `plans/` directory that cannot be listed (a `plans` link that leads
nowhere included) records no completion: `phase complete` refuses, and
`roadmap update-plan-progress`, `state advance-plan` on the last plan and
`requirements ready-ids` leave everything as it was, with the reason
`plan_scan_incomplete`, and say how to repair the folder: restore read access, or
repair or remove a `plans` that is a broken link or not a directory (removing it
drops any plans it was meant to hold). `roadmap update-plan-progress` exits `69`
for it; `state advance-plan` and `requirements ready-ids` exit `0`.

### Phase SUMMARY artifact check

A phase `SUMMARY.md` asserts which files the phase created or modified. On
`phase complete`, each SUMMARY in the phase is scanned for referenced file paths
and any path that is not on disk is reported in the command's existing
`warnings[]` array — the case where a summary reports work that never landed.

**Advisory only.** Findings never block completion; the completion gate is the
phase's `VERIFICATION.md` status, which this does not touch. `/gsd-execute-phase`
surfaces the warnings before advancing.

Scope and limits, so the output is not read as more than it is:

- Paths are recovered heuristically from the SUMMARY body — backticked paths and
  `Created:`/`Modified:`-style lines. Globs, URLs, bare hostnames,
  home-relative (`~/…`) and variable-prefixed (`$HOME/…`) paths, and paths
  resolving outside the project are skipped rather than reported.
- The `key-files:` frontmatter block is **not** read. Its YAML flow-sequence form
  (`created: [a.ts, b.ts]`) is not matched by the prose scan, so a summary whose
  only file claims live there produces no findings.
- Commit hashes in the SUMMARY are **not** resolved here. The pattern matches any
  hex-shaped token in prose, which is too loose to surface.

Every path the scan does recover is checked — there is no cap. The standalone
`verify-summary` verb keeps its historical default of checking the first two.

### `phase-plan-index`: unresolved `depends_on` tokens (ADR-3473 §8.5, #3427/#3885)

A plan's `depends_on:` token must resolve to another plan in the same phase (by
exact id or by canonical id). When a token resolves to neither, the edge is
dropped and the dependent plan becomes a DAG root — `phase-plan-index` now
names this in `warnings[]` instead of silently discarding it:

```text
Plan 03-02: depends_on token "typo-plan-id" does not resolve to any plan in this
phase — edge dropped, wave placement for this plan may be unreliable
```

The token is escaped (quoted, control characters and embedded newlines
backslash-escaped) before it is embedded in the warning, so a `depends_on`
value crafted to contain a newline or a quote cannot forge a second,
fabricated warning entry when `warnings[]` is printed one-per-line.

**The wave-mismatch warning is suppressed for an affected plan.** Normally a
plan whose declared `wave:` disagrees with the computed DAG wave gets its own
warning (`"declared wave: N but depends_on DAG places it in wave M"`). When
the disagreement is caused by a dropped edge on that same plan, that warning
would blame the author for a mismatch the tool itself manufactured by losing
an edge — so it does not fire for that plan; the unresolved-token warning above
stands in its place. A plan with **no** dropped edges and a genuinely wrong
`wave:` still gets the mismatch warning as before.

This does not repair `waves` / `wave` themselves — those fields stay computed
from the DAG with the edge missing, since the edge cannot be invented. A
consumer using `wave` for scheduling (`WAVE_FILTER`, the wave-safety check)
is still working from the degraded assignment; only the diagnostic surfaces
the loss.

### The ROADMAP `**Requirements**:` line grammar

`phase complete` reads each phase's `**Requirements**:` line to decide which
REQ-IDs to mark. The grammar is deliberately small, and it is documented here
because the command now warns about it (#3697) — a warning about a rule that
cannot be looked up is not actionable.

**The canonical form is a comma-separated list of REQ-IDs.** Square brackets are
optional; a REQ-ID is `PREFIX-N`, where the prefix is a letter followed by
letters or digits. Two tolerances are worth knowing because the warnings below
do **not** fire on them: the line is split on commas *and whitespace*, so
`REQ-01 REQ-02` selects both; and the ID shape is matched case-insensitively,
so `req-01` is selected and marked. Write the comma list anyway — it is what
every template and every example uses — but neither spelling is an error:

```
**Requirements**: REQ-01, REQ-02, REQ-03
**Requirements**: [REQ-01, REQ-02, REQ-03]
```

**The "missing from Traceability table" warning reads the same rows the Status write binds** (#6651). Under a `## Traceability` heading every table with a `Status` column counts, its ID in the column whose cells score highest as requirement IDs when no header names an ID (the first column on a tie, so `| Done | Item | Phase | Status |` with `☐ | REQ-01` rows reads `Item`). In a table with a named requirement-ID header, the `#` or `Key` column holding the most requirement IDs (`REQ-02`; a bare row number never admits one) and an unnamed first column holding one compete with the named columns; the ID column is the one with the most requirement-ID cells, then the most bare row numbers, a tie going to a header naming the ID (`ID`, `REQ-ID`), then a bare `Requirement` or `Req`, then `#` or `Key`, then an unnamed first column, then the leftmost, so `| # | ID | Status |` with `REQ-02 | 1` and `TBD | 2` rows reads `#` however many row numbers `ID` holds. Beside a table headed `Requirement`, `Requirement-ID`, `REQ-ID` or `Req #` with a `Status` column, an `ID`- or `Req`-headed risk or decisions table counts only under that heading and only for an ID the file lists as a `- [ ] **ID**` checkbox requirement, for the write and the warning alike; as the only `Status` table it still binds. Compared with earlier releases: a headingless `| Requirement | Phase | Status |` table no longer warns; a table under a level-2 heading other than `## Traceability` is outside the scanned section and warns. A `| Feature | Phase |` table with no `Status` column under the heading is still read on its first column, as before.

**Ranges are not expanded** — `REQ-01 … REQ-05` selects the two endpoints and
nothing between them, and `REQ-01..REQ-05` selects nothing at all, because the
whole token fails the ID shape. This is a deliberate non-feature, not an
oversight: the line is a traceability record, and silently inventing IDs that
appear nowhere in `REQUIREMENTS.md` is worse than declining to.

**A deliberately empty line is written `TBD` or `None`.** Those two words are
the placeholder vocabulary, and they are matched as the line's leading token, so
`None (per ADR-7)` and `**None**` are declared-empty too. **Any other wording
that selects no REQ-IDs warns** — `Deferred`, `N/A`, `Pending`, `TBA`, a bare
`-`, or free prose — because from the command's side an unrecognised word is
indistinguishable from a line that was meant to cite requirements and failed
to. A line whose only content is an HTML comment is not "other wording" and
stays silent, so the shipped template's own `<!-- ... -->` does not warn.

**Write each requirement as a bare ID, separated by a comma.** The line is
split on commas and whitespace only, and nothing else is stripped, so anything
attached to an ID takes the ID with it. `REQ-01; REQ-02` marks **only**
`REQ-02`; so do `REQ-01 ;REQ-02`, `**REQ-01;** REQ-02` and an ID carrying a
stray invisible character. Those are the cases the warning names — it reports
the dropped ID, because this is the quietest way to lose a requirement here
(the command reports `requirements_updated: true` either way).

**What the warning does NOT reach.** Stated so its silence is not read as a
clean bill, and enumerated rather than summarised, because each of these is a
requirement that goes missing without a word. The check fires only when the
thing touching the ID is a `;`, a `:`, or an invisible character:

- **Markdown styling on its own is silent.** `**REQ-01**, REQ-02` drops
  `REQ-01` and says nothing at all. Styling is not evidence that a separator
  was meant. `**REQ-01**; REQ-02` is silent for the same reason — the `**`
  sits between the ID and the `;`, so nothing is touching the ID.
- **Any other attached punctuation is silent.** `REQ-01/ REQ-02`,
  `REQ-01| REQ-02`, `REQ-01. REQ-02`, `REQ-01+ REQ-02`, `REQ-01> REQ-02` and
  their full-width and non-ASCII equivalents (`；`, `，`, `؛`) each mark only
  `REQ-02`. A fully crossed sweep — 21 separators against bare, leading-space,
  trailing-space and both-spaces spellings, 84 combinations — found **34**
  silent under-selections, every one of them a separator glued to exactly one
  of the two IDs. Only `;` and `:` are in the set. Widening it is a live
  option — say the word — but each past widening of this check first fired on
  a citation, so it is not done blind.
- **A dropped ID whose prefix matches nothing selected is silent.**
  `REQ-01, REQ-02: login` is reported; `REQ-01, FOO-02: x` is not. A citation
  is textually identical to a dropped requirement — `REQ-01, see ADR-7:
  section 3` carries `ADR-7:` in exactly the shape `REQ-01;` has — and prefix
  agreement is the only thing that separates them without guessing at prose.
  Anything inside matched parentheses is left alone for the same reason:
  `(see ADR-7: section 3)` is a citation.

The prefix gate is not complete in the other direction either: a citation that
*shares* a selected prefix — `REQ-01, see REQ-7: sec 3` — does warn, naming
`REQ-7` as dropped. Nothing at the token level separates that from a real
drop.

**Dash spellings need a full ID on both sides.** `REQ-01-REQ-05` reads as a
range; `REQ-01-05` does not, and neither does any of its typographic variants
(en dash, em dash, minus sign, and the rest). The reason is that
`PREFIX-<digits><dash><digits>` is also a date (`FY-2026-08`) and a sub-numbered
ID (`API-2-01`), so warning on it would be noise on lines that are perfectly
correct. `..`, `…`, `to`, `thru` and `through` have no such reading and do
accept a bare numeric endpoint (`REQ-01..05`). The cost is that
`REQ-01, REQ-02-05` is not reported; a bare `REQ-02-05` still is, because it
selects nothing.

**What warns, and in which of the three voices.** All go to `warnings[]` and
none blocks completion:

- *"could not be parsed as a comma-separated REQ-ID list"* — the line did not
  yield the requirements it appears to name. That covers two cases, and the
  message says which one it is: ID-shaped text on the line was **not**
  selected, so something was demonstrably dropped; **or** the line selected
  nothing at all while not being a `TBD`/`None` placeholder, in which case
  there may be no ID-shaped text on it whatsoever (`Deferred` takes this
  voice). Either way nothing was marked and the line needs fixing.
- *"contains what reads as a range between two cited REQ-IDs"* — the separator
  is the only thing in question: a separator between two cited IDs could equally
  be a range or an annotation, and the command cannot tell them apart, so it
  states both readings rather than asserting a failure that may not have
  happened. It speaks about the **separator**, not about the whole line. It is
  also the *weakest* of the three claims, so it yields to the other two: a
  demonstrated drop elsewhere on the line makes it a misparse, and an
  unexamined over-cap token makes the line unverified — a voice whose claim is
  that nothing was dropped cannot speak over a token no rule read.

**Each warning carries a machine-readable kind.** The prose goes to
`warnings[]` as before — that field is unchanged and is still an array of
strings — and the kind is emitted beside it as `requirements_line_warning`,
one of `req-line-misparse`, `req-line-range-reading` or `req-line-unverified`.
The field is absent entirely when the line is clean. Key on the kind rather
than on the wording; the wording is free to improve.

Either of those two voices may add a factual note naming **ID-shaped text on the
line that was not selected**. Square brackets *are* stripped — `[REQ-01, REQ-02]`
is the documented form — but parentheses are not, so `(REQ-02)` is not marked.
The command cannot tell that from `(ADR-7)`, which is a citation and correctly
ignored, so it names what it skipped and leaves the judgement to you. Where the
skipped text is `PREFIX-<digits>-<digits>` — the shape the dash rule above
declines to adjudicate, because `FY-2026-08` is a date and `API-2-01` is a
legal requirement id and no rule separates them — it is still named, with that
ambiguity stated alongside it. Naming it and saying why it is ambiguous beats
both alternatives: filtering it hides a real dropped requirement, and reporting
it bare asks you to check whether a date is a requirement.
The third voice is for input the command could not examine: *"could not be
checked ... the REQ-ID selection on this line is unverified"*. Range detection
is bounded at 2,048 characters per token, so a longer token is not classified —
and unclassified is reported, never treated as clean. Selection itself is *not*
bounded, so a valid REQ-ID longer than that is still selected and marked
normally; it only triggers this voice if something beside it could have formed a
range with it, which is the case where the bound actually suppressed a check.

---

## Roadmap Commands

Parse and update `ROADMAP.md`.

```bash
# Extract phase section from ROADMAP.md
node gsd-tools.cjs roadmap get-phase <phase>

# Full roadmap parse with disk status
node gsd-tools.cjs roadmap analyze

# Update progress table row from disk
node gsd-tools.cjs roadmap update-plan-progress <N>
# A plan id and a status word may follow <N> (execute-phase passes `<plan-id> complete`);
# both are ignored, because the progress counts are read from the files on disk

# Write wave notes and cross-cutting constraints under the phase's plan list, from
# PLAN.md frontmatter (an unchanged result writes nothing)
node gsd-tools.cjs roadmap annotate-dependencies <phase>

# The current milestone's phase ids exactly as the window reads them (`scope`,
# `phases`, `phase_count`), with no fallback: compare two readings to catch a narrowed window
node gsd-tools.cjs roadmap milestone-scope
```

When the phase has no writable ROADMAP entry — no matching Progress-table row,
no `### Phase N` detail section (`### [CK.01] NN:` under the bracket
convention), and no checklist bullet this command can update
(the checklist-only form) — the command declines with `updated: false` and a
`missing_phase_details` reason instead of claiming success, and leaves
`ROADMAP.md` byte-identical.

When the phase's plan directory cannot be listed, `update-plan-progress` could not
look: it exits `69` (`UNAVAILABLE`, [exit statuses](#gate-verb-exit-statuses-5170))
with `updated: false` and `reason: "plan_scan_incomplete"` on stdout, and writes
nothing. A caller that stops on a failed query stops here too.

### Checkbox conflicts (`roadmap analyze`)

`roadmap analyze` derives `current_phase`, `next_phase`, and `completed_phases`
from each phase's on-disk status (`disk_status`), not from the ROADMAP
checkbox: a ticked `[x]` is a human annotation with no machine authority
(ADR-3180 §7.4, [#2957](https://github.com/open-gsd/gsd-core/issues/2957)).
The two signals can legitimately disagree, for example a backfilled phase that
has a `SUMMARY.md` and no `PLAN.md` (`disk_status: empty`) or a phase whose
plans are all summarized but which has no passing `*-VERIFICATION.md`
(`disk_status: executed`), both ticked `[x]`.

`checkbox_conflict` lists every such phase so a caller is never handed a
ticked phase, or withheld an unticked-but-verified one, with no signal. It is
always an array when `ROADMAP.md` exists (empty when every phase agrees). A
phase is listed when its `roadmap_complete` differs from
`disk_status === "complete"`. Only phases that have a ROADMAP checkbox are
compared: a phase declared only by a progress-table row, or by a heading with
no checklist entry, has no checkbox to disagree with and is never listed
(its `roadmap_complete` is `false` because there is nothing to read).

| Field | Type | Meaning |
|-------|------|---------|
| `number` | string | Phase number, as in `phases[].number` |
| `roadmap_complete` | boolean | The ROADMAP checkbox state (`true` for `[x]`) |
| `disk_status` | string | The disk-derived status the selectors use |
| `plan_count` | number | Plans found for the phase |
| `summary_count` | number | Summaries paired with a plan |

`roadmap_record` (#5221) maps each phase number (leading zeros stripped per segment; under `phase_naming: custom`, also each custom id such as `AUTH`) to `true` when every recognised ROADMAP record of it — each checklist entry, under any bracket, and its progress-table Status cell — reads complete, else `false`; a phase with no checklist entry or table row is absent, and the whole field is `null` when the phase table does not parse or its `Phase`/`Status` headers are not recognised (a `Plans Complete` table headed in another case or wording). It reads the record only (whatever the disk says); `/gsd-ship` ships only a `true` phase.

The selectors are unchanged: `checkbox_conflict` only reports the
disagreement. To treat a phase as done despite its disk status, verify it
(`verify-phase`) so a passing `*-VERIFICATION.md` exists.
([#4757](https://github.com/open-gsd/gsd-core/issues/4757))

### Milestone window scope (`roadmap analyze`)

`roadmap analyze` scopes its phase list to the current milestone's section of
`ROADMAP.md`. Its JSON output carries a `scope` field describing how much of the
intended input that scoping actually saw:

| `scope` | Meaning |
|---|---|
| `complete` | The window was computed over the whole intended input. `phase_count: 0` here is a **real** answer — a freshly-declared milestone genuinely has no phases yet. |
| `truncated` | The milestone's heading was found, but its window closed before reaching the document's phase region — typically because a closed-milestone heading sits between the active milestone and its `### Phase N:` sections. `phase_count: 0` here is a **non**-answer. |
| `unscoped` | No milestone version could be resolved (or its section is absent) on a ROADMAP that does use versioned milestones, so the result is not milestone-scoped. |
| `unreadable` | `ROADMAP.md` could not be read. |

Before this field existed, all four cases produced the same well-formed
`phase_count: 0` with no error, so a consumer could not tell a genuinely empty
milestone from a scoping failure. Branch on `scope`, not on `phase_count` alone.

A ROADMAP with no versioned milestone headings at all (the free-form legacy
shape) reports `complete`: the whole document *is* the milestone there. Note
this answer is specific to *windowing* — see the next section for why milestone
*identity* answers the same document differently.

### A non-`COMPLETE` scope withholds the percentage entirely (#3217)

`roadmap analyze --json`'s `progress_percent`, `stats --raw`'s `percent` /
`plan_percent`, `query progress --raw`'s `percent`, and `state json --raw`'s
`progress.percent` are now **nullable** — a Tier-2 contract change. When the
phase set a percentage would be computed from is not fully trustworthy (any
scope other than `complete`), these surfaces render **no percentage at all**
rather than a number computed from a truncated, unscoped, or unreadable set:

| Surface | Non-`complete` behavior |
|---|---|
| `roadmap analyze --json` | `progress_percent: null` |
| `stats --raw` | `percent: null`, `plan_percent: null` |
| `query progress --raw` | `percent: null` |
| `state json --raw` | `progress.percent` is **omitted** from the `progress` object (not `0`, not present as `null`) |
| `state update-progress --raw` | `false` — no write; `STATE.md`'s Progress field is left untouched, and a `[gsd-tools] WARNING:` line is written to stderr naming the scope; for an `unscoped` scope the line (and, without `--raw`, a `hint` field) also names the cause (STATE.md's milestone has no matching ROADMAP.md heading, STATE.md names none beside milestone headings, or a Phase title reads as a milestone heading) and its fix; `state sync` names the same cause where it skips Progress |

`0` is a legitimate, real answer under a `complete` scope (e.g. a
freshly-declared milestone with zero phases, or a phase with zero plan files)
and is never withheld — only a non-`complete` scope withholds.

`roadmap analyze --json` gates `total_plans` / `total_summaries` / `phases` /
`completed_phases` on the top-level `scope` field described above (heading
windowing identity), but `progress_percent` is governed by a **separate**
`progress_scope` field — the scope of the phase-directory set the percentage
was actually computed from. The two can legitimately disagree (e.g.
`scope: "complete"` — the ROADMAP heading resolves fine — alongside
`progress_scope: "unreadable"` when `.planning/phases` itself cannot be read),
so a consumer must branch on `progress_scope`, not `scope`, to know why
`progress_percent` is `null`.

### Milestone identity (which milestone, and what it is called)

Milestone identity — the version and name behind `STATE.md`'s `milestone:`
field, `roadmap analyze`'s `milestones[]` array, and the milestone shown by
`query progress`, `stats`, `init manager`, `validate health` and
`workstream create` — is resolved by one implementation:

- `STATE.md`'s `milestone:` field selects the version when present. The ROADMAP
  heuristics are the fallback, not the primary.
- The heading is located by the same canonical locator that computes the
  milestone window, so a `### Phase N: …` heading is **never** read as the
  milestone heading — even when it mentions a version. Previously a ROADMAP
  whose phase heading preceded its milestone heading could write a wrong
  `milestone:` to disk.
- The **name** is the heading text after that heading's own version token, with
  one leading delimiter (`—`, `–`, `:`, `-`) and any trailing `✅`/`📋`/`🚧`
  marker removed. Parentheses are ordinary characters: a milestone named
  `v3.3 — Portability (Windows)` keeps its full name rather than being cut at
  the `(`.
- When identity **cannot** be determined it is reported as absent rather than
  defaulted. A free-form legacy ROADMAP with no version anywhere is `unscoped`
  with no identity — unlike windowing above, there is no version token to
  report, and inventing one would be indistinguishable from a real answer.

Two consumers act on that distinction rather than just displaying it:
`state sync` / `state record-session` write `null` instead of a fabricated
`milestone:`/name, and `phases clear` falls back to its dated archive label
(`archived-<YYYYMMDD>`) instead of filing phase history under a fabricated
`milestones/<version>-phases/` directory.

### `milestone complete` refuses an untrustworthy window

`milestone complete` archives `ROADMAP.md`/`REQUIREMENTS.md` and **moves phase
directories** — a one-way door. When the milestone window's `scope` is
`truncated` — the milestone heading was found but its section closes before
reaching any phase entries, even though the ROADMAP has phase entries
elsewhere — phase scoping cannot be trusted, and the command now refuses
rather than falling back to an over-inclusive filter that would archive every
phase directory in the project. `unreadable` (no ROADMAP.md at all) and
`unscoped` (no section for this version) are pre-existing, legitimately
handled states and are not refused here. Pass `--force --confirm` to override, the same
affordance the unstarted-phase guard uses (`--confirm` is required for any mutating run —
#3726; `--force` alone does not imply it).

---

## Config Commands

Read and write `.planning/config.json`.

```bash
# Initialize config.json with defaults
node gsd-tools.cjs config-ensure-section

# Set a config value (dot notation)
node gsd-tools.cjs config-set <key> <value> [--dry-run]

# Get a config value
node gsd-tools.cjs config-get <key> [--default <value>] [--raw]

# Print the whole project config, search API keys masked
node gsd-tools.cjs config-get --all

# Set model profile
node gsd-tools.cjs config-set-model-profile <profile>

# Migrate legacy config keys to their canonical names. A config.json that cannot be read, is not
# valid UTF-8, does not parse or is not a JSON object fails with config_parse_failed and is left unchanged
node gsd-tools.cjs migrate-config

# Create config.json for a new project from the chosen settings
node gsd-tools.cjs config-new-project '<choices-json>' [--dry-run]

# Merge settings into the global defaults store ($GSD_HOME/.gsd/defaults.json)
node gsd-tools.cjs config-save-defaults '<settings-json>'
```

`config-set --dry-run` validates the key and value and prints what would change (`dry_run: true`, the key, its new value and its previous value, masked for secrets) without writing `config.json`.

`config-get` prints the key's value as JSON. A key absent from the config falls back to the
project root config (when a workstream is active), then to `--default`, then to the key's
schema default; with none of those it fails with `CONFIG_KEY_NOT_FOUND` (`CONFIG_NO_FILE` when
there is no `config.json`). `--default` is parsed
exactly as `config-set` parses its value: `true`, `false` and `null` become those JSON values, a
decimal number (`5`, `-1`, `.5`, `5.0`, `1e3`, with no surrounding spaces and no `0x` prefix)
becomes a number, text starting with `[` or `{` is parsed as JSON (and stays a string if it is
not valid JSON), and anything else is a string, including ` 5`, `0x10` and a number too large to
represent (`1e400`). So `--default '[]'` prints `[]`,
the same as a key set to an empty array.

`--raw` prints the value as plain text for shell use. It is a display format, not JSON: an array
prints its items joined by commas and an object prints `[object Object]`, so read structured
values without `--raw`. Under `--raw`, a `--default` value prints exactly as typed (`007` stays
`007`). Secret keys (`brave_search`, `firecrawl`, `exa_search`, `tavily_search`, `ref_search`, `perplexity`, `jina`, `serply_search`, `keenable_search`) print masked in both modes, and an
unset one prints `(unset)`.

`config-get --all` prints the project's `config.json` (the file `config-path` names, so the
workstream's when one is active) as JSON, with every search API key masked. It prints the stored
content only: no defaults are filled in and nothing is inherited. A missing or unreadable file fails
as `config-get <key>` does. It takes no key and no `--default`.

`config-new-project` takes the chosen settings as one JSON object, nested by section
(`'{"mode":"yolo","workflow":{"research":false}}'`), and layers them over the built-in and
user defaults. A setting of the user defaults (`$GSD_HOME/.gsd/defaults.json`) that holds or may hold
an API key, including a string under a name GSD does not know, is not copied into the project
([the rule](CONFIGURATION.md#global-defaults-and-api-keys)): the output names the settings it left there
(`config-ensure-section` and `config-set-model-profile` do the same when they create the config), and the lookups read them from that file
([Search API keys](CONFIGURATION.md#search-api-keys)). A key passed in the argument is written. It checks each choice with the same key and value rules as `config-set` and
creates nothing if any choice is refused: an unknown key, a value the key does not accept,
or a dotted key (`"workflow.research"`) in place of a nested one. A `null` choice is treated
as not chosen: its key is still checked, and it takes the value it would have had without the
choice (the built-in or user default). That is the creation-time counterpart of `config-set
<key> null`, which removes the key from an existing config.

An object is read as a section whenever settings live under its key, and its entries are
checked one by one. An empty section sets nothing (`"workflow":{}`, `"agent_skills":{}`), with
one exception: below the first level of a dynamic key family
(`"model_profile_overrides":{"claude":{}}`) an empty object is refused as an unknown key, as
`config-set` refuses it. Under a key with no settings below it, an object is a value, held to
that key's rule as `config-set` holds it (`"model_overrides":{"gsd-executor":{}}` is written,
`"mode":{}` is refused). Under a name that is neither, it is refused as an unknown key. A
section given anything but an object is refused, unless its key is itself a setting
(`agent_tools`), where the value is held to that setting's rule as `config-set` holds it. An
empty or blank choices argument is the same as none.

Two differences from `config-set` follow from the input being JSON rather than typed text:

- Values are JSON-typed and never coerced. `config-set workflow.research true` parses the
  text `true` to a boolean; the choice `"research":"true"` is a string and is refused.
- A setting that also has per-entry settings under it (`review.max_prompt_tokens_per_reviewer`,
  `agent_tools`) takes an object of those entries, each checked as `config-set` checks that
  entry's own key: for the reviewer budget `{"codex":5000}` is accepted and `{"a":1}` is
  refused, where `config-set` stores any object given to the setting whole.
  `review.max_prompt_tokens_per_reviewer` also takes a number for itself.

One difference does not: a `null` choice under `__proto__`, `prototype` or `constructor`, for a
key that is otherwise known (`{"model_overrides":{"constructor":null}}`), is refused by the
prototype-pollution guard.
`config-set model_overrides.constructor null` reaches that guard only when the config has a
`model_overrides` section; without one it finds nothing to remove and exits 0, having checked
that the key is known but not that guard. The default config (`config-new-project '{}'`) has
some of these sections (`agent_skills`) and not others (`model_overrides`, `agent_tools`,
`features`), so the difference can hold after creation too.

`--dry-run` prints the config that would be created and writes nothing, with secret keys
masked as `config-set` masks them; any other flag is refused. The choices are checked first,
so a refused choice, malformed JSON included, fails even when `config.json` already exists;
with valid choices and an existing `config.json`, the command reports `already_exists` and
leaves it untouched. The user defaults file is read only to build a new config, so a problem in
it is not reported when the config already exists.

`config-ensure-section`, `config-set-model-profile`, and `migrate-config` accept
`--raw` but do not support `--dry-run`, `--pick`, or `--default`. They reject unsupported flags with a
usage error before writing, including `--json`, `--force`, `--workstream` (`--ws` remains supported), and
repeated global `--cwd` / `--project-dir` flags, including flags before the
profile argument. Extra positional arguments are refused too. The same contract
applies with the `query` prefix. `config-set --dry-run` supports previewing an
individual value change without writing.

`config-save-defaults` is the write behind `/gsd-settings` "save as global defaults" (#5681).
It merges one JSON object into `$GSD_HOME/.gsd/defaults.json` (`~/.gsd/defaults.json` unless
`GSD_HOME` is set and not empty): sections merge key by key, a `null` removes its key, and any other value
replaces. A setting the save leaves unset keeps what is stored: an empty section sets nothing
(`{"workflow":{}}`), `{"parallelization":{"enabled":{}}}` leaves a stored `parallelization: false` as it
was, and a stored section is dropped only when the save empties it (its `null`s, or a spelling it replaces) or when it is the empty section of a spelling the save replaces (`{"planning":{}}` beside a saved `commit_docs`). `parallelization` is a boolean or a section whose `enabled` holds it, and where the stored value and the saved one differ in shape the boolean is merged as `enabled`: a saved `{"max_concurrent_agents":3}` over a stored `false` stores `{"enabled":false,"max_concurrent_agents":3}`, `{"enabled":null}` clears a stored boolean, and a saved `true` over a stored section sets its `enabled` and keeps its other fields. Only a boolean is merged this way: a stored non-boolean, which the loader reads as the default, is replaced by the saved section as before. Keys the settings flow does not manage (`model_overrides`, `effort`, `runtime`,
`resolve_model_ids`, unlisted `workflow` keys) survive a save. The object is held to the
`config-set` key and value rules first, as `config-new-project` choices are, so a key must be
spelled the way `config-set` accepts it: `git.branching_strategy`, not `branching_strategy`
(a few flat spellings, such as `commit_docs`, are accepted). Saving either spelling of a
setting (a value or a `null`; an empty object is neither) removes the other from the store (`research` for `workflow.research`,
`planning.commit_docs` for `commit_docs`), and saving `granularity` removes the retired `depth`, so a
stale value cannot keep winning or be copied into new projects. Outside a project the loader reads a setting from a fixed list (`search_gitignored`, for one, is read only from a project config) under either spelling, the flat one as stored, else the nested one. For `commit_docs` and `search_gitignored`, which new projects write flat, a nested value counts only when it is a boolean, so a hand-written `{"planning":{"commit_docs":"false"}}` is no setting to either and both read the default. A missing file is created, and a store kept as a
symlink is written through to its target, so the link survives; a link whose target is missing
is refused. These keys are never saved: the search flags that new projects detect from this machine
(`brave_search`, `firecrawl`, `exa_search`, `tavily_search`, `ref_search`, `perplexity`,
`jina`, `serply_search`, `keenable_search`). A save that gives one leaves it out and lists it in the result's `skipped`
array (`[]` when none was given). Every other key the `config-set` rules accept is saved,
project-specific settings such as `project_code` or `git.base_branch` included. The store is read the
way the loader reads every config file: one that cannot be read, is not a regular file (a FIFO
or device), is larger than 1 MiB, is not valid JSON, or is not a JSON object is refused and left
as it was. The store is written as 2-space JSON, and a save whose result in that form would be
larger than 1 MiB is refused too, since the loader could not read it. That holds for a save that
changes nothing: a compact hand-written store just under the cap grows past it when rewritten
with indentation, and then no save is accepted until it is made smaller. A write goes to a temp file created exclusively under a
random name and renamed over the store. The temp file is created with the store's own file mode,
narrowed by the umask, or `0600` when that mode cannot be read (a `0400` store whose mode cannot be
read comes back `0600`); a store the save creates gets
`0666` narrowed by the umask. A read-only store you can read (`0400`) is saved over too:
the rename replaces it, and the store file itself is not opened for writing. Depth counts toward the 1 MiB limit too:
each level of nesting adds a level of indentation, so a store of `{"a":…}` 722 levels deep, 4.3 KB
compact, rewrites to more than 1 MiB and is refused like any oversized save. A store nested too deeply
to merge into or serialize at all (several thousand levels on Node 24) is refused as such and left as
it was. A write
that fails therefore leaves the store as it was, and an existing entry at a temp-file name is never
opened. A crash between that write and the rename leaves the temp file
(`defaults.json.tmp.<pid>.<random>`) beside the store, or for a symlinked store beside its target under
the target's name; nothing reads it, and it can be removed. The
rename replaces the store's directory entry, so a store kept as a hard link is no longer shared after
a save: the other name keeps the old contents. Share it with a symlink, which is written through.

A save holds the same lock on `$GSD_HOME/.gsd/` as the installer's own updates to the store,
so two saves, or a save and an install, run one after the other and neither loses the other's
keys. A save waits up to 30 s for the lock. A lock whose owner has exited is reclaimed; a lock
file that names no owner (`$GSD_HOME/.gsd/gsd-install-migration.lock`, left by a crash before
its owner was written) is not, and neither is one whose owner has exited when the file cannot be
removed. The refusal names the file: remove it when no install or save is running, or, when it
names an owner, when that pid is not running.

With `--json-errors`, each refusal carries a typed reason
([json-errors.md](json-errors.md#config-errors-config-get-config-set-config-ensure-section-config-save-defaults)):
`usage` for settings that are not one JSON object (including an empty or blank argument),
that give both spellings of one setting (`commit_docs` and `planning.commit_docs`), or that give
`commit_docs` or `search_gitignored`, under either spelling, a value that is neither a boolean nor `null`
(an object that holds only empty objects, `{}` included, sets nothing and is not refused),
or that give `parallelization` a value that is neither a
boolean, an object nor `null` (the loader would read it as no setting),
`config_invalid_key` for a key that is not a known setting, is written dotted
(`workflow.research` rather than nested) or gives a section a scalar, the reason `config-set` itself
reports for a value it does not accept (`unknown` for most values, `usage` for a malformed number
such as `context_window`), `config_invalid_key` also for `__proto__`, `prototype` or
`constructor` where the schema accepts no such key (a setting or section name, or an entry of
`models` or `phase_commit_docs`), `config_parse_failed` for one of those names as an entry the
schema accepts (`model_overrides.constructor`, `agent_skills.constructor`), which the
prototype-pollution guard then refuses, `config_defaults_invalid` for a store
that is not a readable JSON object, `config_defaults_write_failed` for a failed write or a store
that would grow past 1 MiB, and
`config_defaults_lock_unavailable` when the lock cannot be taken, for example while another
install or save holds it. The lock is released before the result is reported. If releasing it
fails after a refusal, the refusal is still the error, with the release failure added to its
message. If it fails after a save that landed, the error is
`config_defaults_lock_release_failed`, and it carries `saved`, `created`, `path` and `skipped`.

---

## Capability Commands

The capability command family resolves and mutates capability state (ADR-857). One resolved state composes three substrates: the install profile (`.gsd-profile`), the runtime surface (`.gsd-surface.json`), and config gates (`.planning/config.json` `workflow.*`). `enabled = installed && surfaced`; a hook is `active` only when its capability is enabled and its config gate is on.

### `capability state`

```bash
node gsd-tools.cjs capability state [--config-dir <path>] [--raw]
```

Resolves and prints every capability's `installed`, `surfaced`, `enabled`, and per-hook `active` state. Read-only. `--config-dir` selects the runtime config directory (defaults to the resolved Claude home). `--raw` emits JSON.

### `capability set`

```bash
node gsd-tools.cjs capability set <id> [--on | --off] [--gate <key>=<true|false>]... [--config-dir <path>] [--runtime <name>] [--scope <global|project>] [--raw]
```

Mutates one capability, re-resolves, and reports the result. Two axes:

- `--on` / `--off` (aliases `--enable` / `--disable`): the capability on/off switch, applied through the runtime surface. `--off` unsurfaces the capability; the change is reversible and reclaims the surface budget. A capability that owns no skills has no surface footprint — use `--gate` for those.
- `--gate <key>=<true|false>` (repeatable): toggles one of the capability's own config keys (a hook gate) within an enabled capability.
- `--runtime` / `--scope`: materialise the surface change for that runtime's artifact layout.

After writing, the command re-resolves and prints two message classes to stderr: errors (non-zero exit) — unknown capability id, a `--gate` key the capability does not own, a non-boolean gate value, or `--on` for a capability whose skills are not in the install profile; warnings (exit 0) — `--on`/`--off` on a skill-less capability, a capability left surfaced while every hook is gated off ("present but dead"), or `materialize skipped: …` when `--runtime` on a global layout could stage only from an installed gsd-core source it cannot verify (`gsd-file-manifest.json` missing or unparseable while the source directories are present, and no `.gsd-source` marker names another complete source): the capability state is saved, nothing is re-staged, and the next gsd-core install re-stages it. Exit status is non-zero only when a requested change could not be applied; with no usable source at all, `--runtime` still fails with `materialize failed: …`.

**Examples:**

```bash
# Turn the UI capability off
node gsd-tools.cjs capability set ui --off --config-dir ~/.claude

# Keep the capability on, gate one hook off
node gsd-tools.cjs capability set code-review --gate workflow.code_review=false
```

---

## Teams Status

### `query teams-status`

```bash
node gsd-tools.cjs query teams-status [--active]
```

Read-only detector for claude-code's experimental agent-teams feature (issue #1355). Resolves the runtime via the canonical `GSD_RUNTIME` → `config.runtime` → per-install runtime marker → `'claude'` precedence (#3897), then checks `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`.

**Default (no flags):** prints a JSON object and exits 0:

```json
{
  "active": false,
  "runtime": "claude",
  "env_present": false,
  "source": "off: flag absent"
}
```

Fields:

| Field | Type | Description |
|---|---|---|
| `active` | boolean | `true` only when `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` is strictly truthy (`"1"` or `"true"`, case-insensitive) **and** the resolved runtime is `"claude"` |
| `runtime` | string | The resolved runtime name (e.g. `"claude"`, `"codex"`) |
| `env_present` | boolean | `true` when the env flag is set to a strictly-truthy value |
| `source` | string | One of: `"on: env"`, `"off: flag absent"`, `"off: non-claude"` |

**`--active` flag:** exits 0 if `active` is true, exits 1 otherwise. Prints nothing. Useful in bash conditionals:

```bash
if gsd_run query teams-status --active >/dev/null 2>&1; then
  echo "agent-teams is on"
fi
```

This command is strictly read-only — no config writes, no disk mutation.

---

### `query eval.score`

```bash
node gsd-tools.cjs query eval.score --covered <N> --total <N> --infra <tooling>,<dataset>,<cicd>,<guardrails>,<tracing>
```

Deterministic scorer for eval-auditor results. Computes coverage, infrastructure, and overall scores from audited inputs. Called by `gsd-eval-auditor` in its `calculate_scores` step — agents must not recompute these values by hand.

**Inputs:**

| Flag | Type | Description |
|---|---|---|
| `--covered` | integer | Number of eval dimensions scored COVERED |
| `--total` | integer | Total planned eval dimensions |
| `--infra` | string | Comma-separated list of 5 infra component statuses (order: tooling, dataset, cicd, guardrails, tracing); each value is `ok`, `partial`, or `missing` |

**Output JSON:**

| Field | Type | Description |
|---|---|---|
| `coverage_score` | number | `covered / total × 100` |
| `infra_score` | number | `(sum of component weights) / 5 × 100` (`ok`=1, `partial`=0.5, `missing`=0) |
| `overall_score` | number | `(coverage_score × 0.6) + (infra_score × 0.4)` |
| `verdict` | string | `PRODUCTION READY` (80–100) / `NEEDS WORK` (60–<80) / `SIGNIFICANT GAPS` (40–<60) / `NOT IMPLEMENTED` (0–<40) |

**Example:**

```bash
node gsd-tools.cjs query eval.score --covered 3 --total 5 --infra ok,partial,missing,ok,ok
# → {"coverage_score":60,"infra_score":70,"overall_score":64,"verdict":"NEEDS WORK"}
```

This command is strictly read-only — no config writes, no disk mutation.

---

### `query context-predicates`

```bash
node gsd-tools.cjs query context-predicates --class <CLASS> | --prefix <dotted.prefix> | --contains <text>
```

Selector surface for the `CONTEXT.md` predicate fact-store (ADR-1671, #2928). Parses the repo-root `CONTEXT.md` **live** on every call via the compiled `context-predicates.cjs` — it never reads the committed `docs/CONTEXT-INDEX.json` (that artifact is a CI drift-guard byproduct, not a query source, so it can never go stale relative to the live predicates it answers about).

**Selectors** (at least one required; when more than one is given they are ANDed together):

| Flag | Type | Description |
|---|---|---|
| `--class <CLASS>` | string | Exact match on the predicate's class (the segment before the first `.`) |
| `--prefix <dotted.prefix>` | string | Match predicate ids starting with this dotted prefix |
| `--contains <text>` | string | Case-insensitive substring match against `id + ' ' + value` |

Each flag also accepts the inline-assignment form (`--contains=<text>`), which is the escape
hatch for a flag-shaped value the space-separated form cannot express — e.g.
`--contains=--dry-run` to search for the literal substring `--dry-run`. The space-separated form
(`--contains --dry-run`) always reads a following `--...` token as a missing value, by design.

**Output JSON:**

```json
{
  "matched": 2,
  "predicates": [
    { "id": "RULESET.EXAMPLE", "klass": "RULESET", "value": "…", "line": 42, "section": "Glossary" }
  ]
}
```

| Field | Type | Description |
|---|---|---|
| `matched` | number | Count of predicates satisfying all given selectors |
| `predicates` | array | Each entry is a live `Predicate` — `id`, `klass`, `value`, `line` (1-based source line), `section` (nearest enclosing heading) |

This command is strictly read-only — no config writes, no disk mutation. See [ADR-1671](adr/1671-dynamic-context-management-platform.md) and [Architecture — CLI Tools](ARCHITECTURE.md#cli-tools-gsd-corebin).

---

## Intel Commands

```bash
node gsd-tools.cjs intel query <term>
```

Searches every JSON intel file under `.planning/intel/` (keys and values, including
`arch-decisions.json`) for `<term>`. No-ops with `{ enabled: false }` when the `intel`
capability is not active (`intel.enabled` in config).

**Output JSON:**

```json
{ "matches": [{ "source": "file-roles.json", "entries": [...] }], "term": "…", "total": 3, "truncated": false }
```

| Field | Type | Description |
|---|---|---|
| `total` | number | Count of matched entries across every intel file |
| `truncated` | boolean | `true` when the recursive walk of at least one intel file hit the 48-level depth ceiling before finishing — see below |

### The 48-level recursion ceiling and `truncated` (ADR-3473 §8.5, #3885)

The search recurses into nested objects/arrays up to **48 levels deep** (the bound is on
depth, not breadth or total node count — a wide-but-shallow structure is unaffected). A
match at or above the ceiling is not returned, and `truncated` is set to `true` on the
result so a caller can tell "I stopped looking" apart from "there is no match here."

`truncated: false` means the walk reached the bottom of every branch it visited — it does
**not** by itself mean anything was found; check `total` for that. Before this fix, a
search past the ceiling threw an uncaught `RangeError: Maximum call stack size exceeded`
instead of returning a diagnosable result; a shallower search (depth ≤ 48) is unaffected
and its result is unchanged.

---

## Model Resolution

```bash
# Get model for agent based on current profile
node gsd-tools.cjs resolve-model <agent-name>
# Raw output returns the selected model ID/tier.
# JSON output also includes profile and, when the active runtime supports it,
# reasoning_effort.
```

Agent names: `gsd-planner`, `gsd-executor`, `gsd-phase-researcher`, `gsd-project-researcher`, `gsd-research-synthesizer`, `gsd-verifier`, `gsd-plan-checker`, `gsd-integration-checker`, `gsd-roadmapper`, `gsd-debugger`, `gsd-codebase-mapper`, `gsd-nyquist-auditor`

```bash
# Resolve a specialist executor's model, falling back to another agent's resolution
node gsd-tools.cjs query resolve-model <agent-name> --fallback-agent gsd-executor
```

| Flag | Effect |
|---|---|
| `--fallback-agent <name>` | When `<agent-name>` has no usable `model_overrides` entry and no catalog tier, `model` and `tier` resolve as `<name>` instead of the generic profile default. `effort` stays resolved by `<agent-name>`. A missing value (the flag as the last token, followed by another flag, or an empty value) is a usage error (`Missing value for --fallback-agent`, exit code 1), as for the other value flags. `<name>` must be a GSD agent; a value that is not one is ignored. JSON output adds `fallback_agent: "<name>"` when the fallback applied. Without the flag, output is unchanged. |

**Session advisor (`host_modifiers`, #6208).** On Claude Code, when an advisor is active, the JSON output adds `host_modifiers: { "advisor": "<model>" }`. Every agent the run spawns inherits that advisor. An advisor is active when Claude Code's `advisorModel` setting is set in managed, project-local, project or user settings (the first file in that order that sets it wins) and `CLAUDE_CODE_DISABLE_ADVISOR_TOOL` is not set. The key is absent when no advisor is set, when the advisor is turned off, on any other runtime, and when GSD cannot read the value: a settings file it cannot parse, or a value outside the model-id characters `A-Za-z0-9._:/@-`. `--raw` output is unchanged. An advisor set for one session with the `--advisor` launch flag is not visible to GSD.

---

## Executor Routing and Dispatch Identity

Used by `execute-phase` for per-plan executor routing (`agent_hint:`, see [PLAN.md](reference/plan-md.md#per-plan-executor-routing)).

```bash
# Resolve a plan's agent_hint to the subagent_type to dispatch
node gsd-tools.cjs query resolve-agent --name <hint> [--json]
# ...or read the hint from the plan on disk (honours workflow.agent_hint_routing)
node gsd-tools.cjs query resolve-agent --plan <id> [--phase <n>] [--json]

# Resolve and record the dispatch isolation decision for one plan
node gsd-tools.cjs query dispatch-isolation --phase <n> --plan <id> [--force-isolation <mode>] [--json]

# Record a dispatch isolation decision directly
node gsd-tools.cjs query record-dispatch-isolation --isolation <harness-worktree|orchestrator-worktree|none> \
  [--harness-flag <flag>] [--phase <n>] [--plan <id>] [--executor-type <agent>]
```

| Verb | Executor behavior |
|---|---|
| `resolve-agent` | With `--name`: prints the hint when an agent file for it exists on the active runtime, else `gsd-executor`. With `--plan` (and optional `--phase`): reads that plan's `agent_hint:` and resolves it the same way (`--json` carries `requested`, the hint or `null`, and `fallback`, true when the hint was not found or not used, as with `--name`); `workflow.agent_hint_routing: false`, an unknown plan, or a plan id found in more than one phase prints `gsd-executor`. A hint naming a GSD role other than `gsd-executor` (compared trimmed and case-insensitively) is refused: prints `gsd-executor`, writes a warning to stderr, and `--json` adds `refused: "non-executor-role"`. |
| `dispatch-isolation` | Records the executor with the decision, derived from the plan files with the same rules as `resolve-agent --plan`. With `--plan`: `executor_type` is that plan's routed executor (the phase is looked up when `--phase` is empty). With `--phase` only: `executor_types` lists the routed executors of every plan in the phase other than `gsd-executor` (at most 64; names beyond the cap, or that do not fit the record, are reported on stderr: "capped at 64 names or did not fit the record"). With neither `--phase` nor `--plan`: `executor_types` lists the routed executors of every milestone phase. |
| `record-dispatch-isolation` | `--executor-type` records that agent as the executor. A value that is not a bare agent name (letters, digits, `.`, `_`, `-`; no `..`; at most 128 characters) is recorded as `null`. An `--executor-type` naming a GSD non-executor role (for example `gsd-verifier`) is refused with a stderr warning (`warning: --executor-type "<name>" names a GSD non-executor role; recording no executor (#6213)`) and records no executor. |
| `inspect-dispatch-isolation` | Records nothing; recording-only flags are rejected. |

The isolation guards treat a dispatch as an executor when (a) it is `gsd-executor`; (b) any well-formed dispatch record in the project (keyed records under `.gsd/dispatch-isolation/` and the legacy slot), at most 24 hours old by `written_at`, names its type in `executor_type` or `executor_types`, whatever its phase or plan; or (c) its prompt carries the `[gsd:dispatch …]` marker and its type is not a GSD role (a GSD role is never an executor dispatch, and both hooks return before the record scan). Classification fails closed, treating a valid agent name that is not a GSD role as an executor, when the record scan hits its bound (more than 1024 entries in `.gsd/dispatch-isolation`), when `.gsd` or `.gsd/dispatch-isolation` exists but is a link, not a directory or unreadable, when a recent `.json` record file (the suffix is matched case-insensitively, so `.JSON` counts too) or the legacy slot is refused or malformed, when a recent record's `written_at` is more than 5 seconds in the future, or when any recent record has `executor_types_truncated: true`. While any of these holds, every valid non-GSD-role agent, host built-ins such as `Explore` included, is held to the worktree rule exactly as `gsd-executor` is; recover by case: (i) A legacy slot `.gsd/dispatch-isolation-sentinel.json` that is refused or malformed: remove it (or rewrite it as valid JSON). (ii) `.gsd` or `.gsd/dispatch-isolation` that is a link or any other non-directory: replace it with a real directory. (iii) A truncated record (more than 64 hinted executors in a phase or milestone, or names over the record's byte budget): shorten or reduce the `agent_hint` names; every phase- or milestone-level write rewrites the record, and the case clears 24 hours after the last write. (iv) A recent record whose `written_at` is in the future (beyond the clock-skew allowance), or a future-dated legacy slot: the legacy slot (`.gsd/dispatch-isolation-sentinel.json`) clears on the next dispatch-isolation write; a keyed file clears 24 hours after its mtime (the writer prunes it and the reader stops counting it) or when removed by hand. (v) A scan overflow (more than 1024 entries in `.gsd/dispatch-isolation`): remove stale entries from `.gsd/dispatch-isolation/` until 1024 or fewer remain, or remove the directory (it is recreated on the next write). (vi) An unreadable `.gsd` or `.gsd/dispatch-isolation` directory: restore read and execute permission on it. (vii) A recent keyed record file in `.gsd/dispatch-isolation/` that the reader refuses or rejects (malformed, wrong key, hard link, link, FIFO, device, unreadable (mode 000), no phase, oversize): remove it. Records are otherwise pruned after 24 hours. `--json` on `dispatch-isolation` adds `executor_types_truncated: true` when the phase-level list did not fit the record. A plain query that holds a recorded `none` writes no decision; it writes the executor identity it derives for its own scope to `.gsd/dispatch-isolation-identity/` (one file per scope), which the guards read beside the records above, with the same bounds and fail-closed cases; a query that cannot write that file still holds and records no decision, and any write that records a decision for a scope removes that scope's file. While a fresh caller `none` inside its ten-minute hold window is among the records read (of any scope), classification also fails closed in the states that stop that write: the held record's phase or plan is not a bare name, a directory sits at an identity file name (`all.json`, `phase+…`, `plan+…`), `.gsd/dispatch-isolation-identity` (or, with none, `.gsd`) cannot be written and searched, or `.gsd/.gitignore` is a link. Recovery is the same, reading `.gsd/dispatch-isolation-identity` wherever (ii), (v), (vi) and (vii) name `.gsd/dispatch-isolation`; (viii) for those states, remove the directory at the file name, restore read, write and execute permission, replace the linked `.gitignore` with a regular file, or record the decision again for a bare phase and plan; each also clears once no such caller `none` remains, at the latest ten minutes after the latest one's decision, except that an identity directory that cannot be listed is also a scan overflow (vi); a truncated identity file clears when a decision is recorded for its scope, when the next held query rewrites it, or 24 hours after it was written, or remove it. Background: [About executor identity](explanation/executor-identity.md).

---

## Verification Commands

Validate plans, phases, references, and commits.

```bash
# Verify SUMMARY.md file
node gsd-tools.cjs verify-summary <path> [--check-count N]

# Check PLAN.md structure + tasks
node gsd-tools.cjs verify plan-structure <file>

# Check every plan has a completion record: no SUMMARY, or one with `status: blocked`, reads incomplete.
# `incomplete_plans` names both; `summary_count` counts SUMMARY files, blocked ones included.
node gsd-tools.cjs verify phase-completeness <phase>

# Check @-refs + paths resolve
node gsd-tools.cjs verify references <file>

# Batch verify commit hashes
node gsd-tools.cjs verify commits <hash1> [hash2] ...

# Check must_haves.artifacts
node gsd-tools.cjs verify artifacts <plan-file>

# Check must_haves.key_links
node gsd-tools.cjs verify key-links <plan-file>

# Schema files the phase's plans change with no database push evidenced (--skip bypasses it)
node gsd-tools.cjs verify schema-drift <phase> [--skip]

# The phase's RESEARCH, PATTERNS, VALIDATION and SPEC files older than its CONTEXT.md
node gsd-tools.cjs verify context-drift <phase>

# Print the path of the phase's verification report (empty when it has none)
node gsd-tools.cjs verification resolve-file <phase-dir>

# covered_files and covered_digest for a VERIFICATION.md (--raw prints the digest)
node gsd-tools.cjs verification fingerprint <phase-dir> <file>... [--files <a,b>]

# Append an audit section `## <heading> <date>` to a *-SECURITY.md or *-VALIDATION.md file
node gsd-tools.cjs verification append-audit <file> --heading <text> --rows <json-object> [--date <date>]
```

**Exit status (#5170).** These verbs are verdict-driven: the JSON on stdout is the verdict and is unchanged, and the exit status follows it, so a caller can branch on `$?`. `0` = positive verdict (`valid` / `complete` / `all_valid` / `all_passed` / `all_verified` is `true`); `1` = negative verdict (read the JSON for what failed); `66` (`NO_INPUT`) = the plan was read and declares nothing to verify (`verify artifacts` with no `must_haves.artifacts`, `verify key-links` with no `must_haves.key_links`); `69` (`UNAVAILABLE`) = the verb could not look (the plan or document is absent or unreadable, the phase did not resolve, the directory is not a git work tree): never a clean exit. A plan file that exists but is empty was read: for `verify artifacts` and `verify key-links` it is `66`, for `verify plan-structure` a negative verdict (`1`). `verify schema-drift` is the exception: it is also the capability gate dispatched as `check verify-schema-drift`, whose consumer reads `.block` from stdout and routes a non-zero exit by `onError`, so a blocking drift verdict stays exit `0` and only "could not look" exits `69`.

`verify key-links` confines each link's `from:`/`to:` to the project directory (#3493): a path that resolves outside the project (via `../` traversal, an absolute path, or a symlink) is never read. That link's `links[]` entry reports `path_rejected: "from"` or `path_rejected: "to"` (whichever field was rejected) alongside `verified: false`, without echoing the underlying path-confinement error (which would embed an absolute host path). A rejected link fails independently — it does not abort evaluation of the other links in the same plan, and does not set `path_rejected` on links whose paths resolve inside the project.

### Gate verb exit statuses (#5170)

The exit status of a gate verb is a function of its verdict (`gateExitOutcome`, [Gate Exit Module](../CONTEXT.md)); no verb picks a code itself. The stdout JSON is authoritative in every row.

| Exit | Outcome | Meaning |
|---|---|---|
| `0` | `PASS` | Positive verdict; or, in payload mode, any delivered verdict including a blocking one |
| `1` | `FAIL` | Negative verdict (status mode only). Also `error()` (a usage or runtime failure), which prints nothing on stdout |
| `66` | `NO_INPUT` | The evidence was read and the scope it defines is genuinely empty (status mode: `verify artifacts` with no `must_haves.artifacts`, `verify key-links` with no `must_haves.key_links`) |
| `69` | `UNAVAILABLE` | The gate could not look: the evidence is absent where it must exist, unreadable (`EISDIR`, `EACCES`, `EIO`, an encoding failure), the phase did not resolve, or a plan scan did not see every plan. Never `0` |

| Mode | Verbs | Verdict is carried by | Non-zero exit means |
|---|---|---|---|
| Status | `phase uat-passed`, `verify artifacts`, `verify plan-structure`, `verify phase-completeness`, `verify references`, `verify commits`, `verify key-links` | stdout JSON and `$?` (`valid` / `complete` / `all_valid` / `all_passed` / `all_verified` / `passed`) | `1` negative verdict, `66` empty scope, `69` could not look |
| Payload | every `check <verb>`, `verify schema-drift`, `verify codebase-drift`, `verify context-drift`, `check prohibition-enforcement` | stdout JSON, `.block` | only `69` (or an `error()`): the gate dispatch routes a non-zero status by `onError`, so a blocking verdict stays `0` |

One verb outside the gate set uses the same status: `roadmap update-plan-progress` exits `69` when the phase's plan directory cannot be listed (`reason: "plan_scan_incomplete"` on stdout, nothing written).

`phase uat-passed` exits `0` when `passed` is `true` and `1` when it is `false` with the JSON on stdout; a phase it cannot read is `error()` (exit `1`, stdout empty), so the two are told apart by whether stdout is empty. `verify commits` outside a git work tree answers `{"error":"Not a git repository"}` with `69`. `verify schema-drift` reads `files_modified` through the Frontmatter Module, so a YAML block sequence and CRLF line endings yield their files (#4562). `verify plan-structure` flags a `! grep -q 'LIT' f` negative gate whose literal also appears in the same task `<action>`, as it does for the positive form (#4541). To handle every status from a script see [Handle gate verb exit statuses](how-to/handle-gate-verb-exit-statuses.md).

### `verify codebase-drift` (structural drift of the codebase map, #2003, #5134)

```bash
node gsd-tools.cjs verify codebase-drift
```

Compares the changes since `last_mapped_commit` against the codebase map in force and reports whether the map has drifted past `workflow.drift_threshold`. Warn-only by contract: an internal failure returns a `skipped` payload, never an error. A non-blocking verdict computed from fewer documents than the map has (a map document that could not be read) exits `69` with the payload plus `documents_unreadable`; a blocking verdict stands and exits `0` (payload mode, #5170).

**Which map.** With a workstream active, the command reads that workstream's `codebase` folder when it holds `STRUCTURE.md`, else the project's `codebase` folder; every answer that looked for a folder names it in `codebase_dir` (relative to the project, `/` separators).

**Territory.** The command reads all seven generated documents (`STACK.md`, `ARCHITECTURE.md`, `STRUCTURE.md`, `CONVENTIONS.md`, `TESTING.md`, `INTEGRATIONS.md`, `CONCERNS.md`). A directory is *mapped* when its path appears, at a path-component boundary, in any of them. `STRUCTURE.md` is still required; the other six are optional, so a partial map works.

**Categories.** Added files are drift outside mapped territory; modified and deleted files are drift inside it (an edit or deletion changes something the map describes).

| Category | Change | Rule |
|---|---|---|
| `new_dir` | added file | its directory is not mapped |
| `new_file` | added file | it sits at the repository root and no generated document names it |
| `barrel` | added file | a barrel export at `(packages\|apps)/*/src/index.*` |
| `migration` | added file | a migration file |
| `route` | added file | a route module under `routes/` or `api/` |
| `modified` | modified file | its directory is mapped |
| `deleted` | deleted file | its directory is mapped |

A rename counts its old path as `deleted` and its new path as an addition; a typechange counts as `modified`. For an added file the specific category (`migration`, then `route`, then `barrel`) wins over `new_dir`. Every element counts toward `workflow.drift_threshold`.

**Skip reasons** (`skipped: true`, with `reason`): `no-structure-md` (no `STRUCTURE.md`), `cannot-read-structure-md` (`STRUCTURE.md` is not a regular file or is larger than 1 MiB), plus the existing git and baseline reasons. Any other document that is not a regular file or is larger than 1 MiB is unreadable: it is left out and listed in `documents_unreadable`.

**Payload fields added by #5134:**

| Field | Meaning |
|---|---|
| `documents_read` | The map documents that were read |
| `documents_unreadable` | Map documents (other than `STRUCTURE.md`) that were skipped as unreadable |
| `withheld_paths` | The first 50 paths withheld from output, display-escaped, each capped at 200 characters |
| `withheld_count` | Total number of withheld paths, before the cap of 50 |

`elements[].path` values are display-escaped: control, bidirectional and zero-width characters are shown as `\uXXXX`.

**Path allowlist.** `affected_paths`, the `--paths` argument and every path listed in `message` pass only through one allowlist: components of ASCII letters, digits, `_`, `.` and `-`, separated by `/`; no `..` component, no lone `.`, not absolute. A path that fails is never printed in `message`; the message instead states `N path(s) withheld: not passed to the mapper or listed (absolute, traversal, whitespace, non-ASCII or shell-metacharacter characters)`. A directory with a non-ASCII or space-containing name is therefore withheld and counted, not silently dropped. `spawn_mapper` is `false` when no safe path remains, so `auto-remap` does not run (an empty `--paths` would remap the whole repository); `action_required` and `directive` are unchanged.

### `verification status` (the verification verdict, #5118)

```bash
node gsd-tools.cjs verification status <phase-dir> [--pick <field>]
```

Reads the phase's `*-VERIFICATION.md` frontmatter and answers with one member of a **closed enum**, projected through **one routing table** (`VERIFICATION_ROUTES` in `src/verification.cts`, ADR-5057 Phase 4). Every workflow that needs the verdict reads this answer; none re-reads the report or branches on a status word of its own.

| `status` | Meaning | `route` (bare command) |
|----------|---------|------------------------|
| `passed` | Report says `passed` and its covered-input fingerprint is current | `""` (continue) |
| `gaps_found` | Report says `gaps_found` | `plan-phase` (`next_command` carries `--gaps`) |
| `human_needed` | Report says `human_needed` | `verify-work` |
| `stale` | Covered source changed after the verifier ran, or (older v1/v2 reports) a current plan/summary was never declared in `covered_files` | `execute-phase` (its shared verification step re-runs the verifier) |
| `missing` | Phase directory exists but holds no report, or the report has no `status` | `execute-phase` (resumes at the verification gates) |
| `unparseable` | The report's frontmatter is not YAML | `""` (fix the report itself) |
| `phase_dir_not_found` | There is no phase directory at that path | `""` (a usage error — see below) |

The JSON result carries `status`, `next_action`, `next_command` (the route projected for the project's runtime, for example `/gsd-execute-phase 3` or `$gsd-execute-phase 3` on Codex), and — additive since #5118 — `route`, the bare command from the same table entry, so the two can never disagree. `message` is present only where a usage error needs one. `uncovered_artifacts` (#4817) is present only on a `stale` result for an older v1/v2 report that never declared some current plan or summary in `covered_files`: it lists those file names, and `next_action` names them and says whether a covered file also changed, so "a covered file changed" and "an artifact was never covered" read differently. The remedy and route are the same. A report written by the current fingerprint verb (v5) cannot reach that state: it covers the phase's own artifacts itself. Fingerprints from v4 on hash CRLF byte pairs as LF, preserving every other byte (including lone CR and non-UTF-8 input), so a line-ending-only checkout rewrite leaves the report fresh. Stored v1–v3 fingerprints are recomputed with their original raw-byte semantics; upgrading does not re-fingerprint them. From v5 (#6811), a phase in a scope's `milestones/<v>-phases/` archive shares that scope's `ROADMAP.md`, `REQUIREMENTS.md` and other direct children, as a phase in its `phases/` does. Moving a phase directory with no byte changed leaves a report of any version `passed` (#6811) when the move is one the movers make: from `<scope>/phases/<dir>` to `<scope>/milestones/<v>-phases/<dir>` or `<dir>.N` (`milestone complete` with or without `--ws`, `phases clear`, the cleanup workflow's `mv`, or the same `git mv` by hand), or with its whole workstream from `<root>/workstreams/<ws>/` to `<root>/milestones/ws-<ws>-<date>[-N]/` (`workstream complete`). When the digest does not match at the declared paths, the check recomputes it as it was emitted, reading each moved file where it lives now, and accepts the move only when that reproduces the stored digest exactly, so one changed covered byte still reads `stale`. A planning document the complete-milestone workflow deletes after archiving it (`REQUIREMENTS.md`) is read from its `milestones/<v>-REQUIREMENTS.md` copy. Only the report's own phase directory and its planning root are relocated: a covered file in another phase directory that moved too still reads `stale`, and so does a phase moved back out of an archive. `moved_files` (#4857) is present on a `stale` result whose digest moved and names the declared covered files modified after the report was written, at their current path when the phase directory moved (#6811) (by clean commit time, or mtime for an uncommitted edit; report paths and shared planning documents are excluded exactly as the digest excludes them; until a move is committed the report is timed by its mtime, so a file committed after that can be named too), so an edit to a covered file reads differently from a missing artifact or a self-covering report. It is advisory: the digest alone decides staleness, and a stale report that carries no `moved_files` was not invalidated by an edit to a file it covers. `staleCheckIndeterminate` is unchanged. The `init *` bundles expose the same bare command as `verification_route` beside `verification_next_command`, and each `planning inspect` phase carries `verification.route` beside `verification.status`.

- **`phase_dir_not_found`** is a usage error, not a verification state: nothing was there to look in (a dangling symlink and a path that is a regular file both read this way). It has no next command — re-running `execute-phase` could re-run a phase already archived under `.planning/milestones/`. Resolve the directory with `find-phase`.
- **`unknown` no longer exists.** A `status` outside the set used to route as `unknown` to `execute-phase`; that is now the hard error below, and no command emits `unknown`.
- **A report may carry only `passed`, `gaps_found`, or `human_needed`.** Any other value — `verified`, `Passed`, `stale` (a reader-only member), a number — fails every command that reads the report with `verification_status_invalid`, stdout empty, naming the file, the value (quoted, control characters escaped, truncated at 120 characters) and the accepted values. Recovery: set the report's frontmatter `status:` to one of the accepted values, or delete the report (it then reads `missing` and routes to `execute-phase`, whose verification step regenerates it). `validate health` reports the same file as warning `W030` instead of failing.
- **No write before the error.** A command that writes (`phase complete`, `phase remove`, `state sync`, `milestone complete`, `milestone archive-quick`, `validate health --repair`) validates every report it will read before its first write, so a refused report leaves `STATE.md`, `ROADMAP.md` and the phase directories untouched.
- **Exact match, no folding (behavior change).** The check is an exact string match. Case-folded and legacy statuses — `Passed`, `pending`, `partial` — that `phase complete`'s warning pre-scan and `audit-uat` used to fold into a known status now hard-error like any other out-of-set value, on every command; correct the report's `status:` to an accepted value.
- **`missing` on `verify-work`.** `/gsd-verify-work` runs the regeneration step for a `stale` report, and for a `missing` one only when every plan has a `SUMMARY.md` (the verify step never ran on an executed phase). A `missing` report on a phase that is not fully executed does not dispatch it: the command blocks with `next_command` (`execute-phase`) instead.
- **Containment.** Two checks, both before any read. The phase directory must resolve under its phases root, and the report (and each `*-UAT.md` and `*-HUMAN-UAT.md`) must resolve inside its phase directory. Anything that escapes (a symlink out of the project) is never read and none of its content reaches any output: an escaped report reads `missing` from `verification status`, an escaped UAT file is treated as absent, and an escaped phase directory reads `missing` from `verification status` but `phase_dir_not_found` from `init verify-work`.

### `verification all-summarized` (execute-phase's all-plans-summarized decision, #6096)

```bash
node gsd-tools.cjs verification all-summarized <phase-dir> [--filter-active] [--plan-index <json|@file:path>] [--phase-marked <true|false>] [--pick <field>]
```

When every plan in a phase has a `SUMMARY.md`, `execute-phase` has no plan work left to dispatch. Whether it then exits, presents a route, or resumes at the verification gates is decided here, by code, so a judgment such as "this change is test-only" cannot override the owner's staleness verdict. The result is `{ "decision": <one of the values below> }`, plus the full `verification status` result (`status`, `next_action`, `next_command`, `route`, ...) whenever the decision needed the report, so a caller can `--pick decision` and, for `present-route`, read `next_action` and `next_command` from the same call.

`--filter-active` says a `--gaps-only` or wave filter is set. `--plan-index` is `phase-plan-index`'s own output (inline JSON, or the `@file:` form it prints for a large one); the blocked and not-ready skips are derived from it by the command, never asserted by the caller: an incomplete plan (no `has_summary`) with a non-empty `blocked_by` is a blocked skip, one with `ready: false` is a not-ready skip. It is required unless `--filter-active` already decides. `--phase-marked` is the roadmap checkbox from `roadmap.analyze` (`roadmap_complete`); any value other than `true`, including an empty one, reads as not marked. An unknown flag, a missing or unparseable plan index, and a valueless option are errors.

| `decision` | When (first match wins, in this order) |
|------------|-----------------------------------------|
| `exit-filtered` | `--filter-active` |
| `exit-blocked` | the plan index holds a blocked skip |
| `exit-not-ready` | the plan index holds a not-ready skip |
| `resume-at-gates` | the owner's `route` is `execute-phase`: a `stale` or `missing` report, on both sides of `--phase-marked`, whatever the report's own `status` field says |
| `update-roadmap` | a fresh `passed` report and the phase is not marked complete |
| `exit-unchanged` | a fresh `passed` report and the phase is marked complete |
| `present-route` | any other route (`gaps_found`, `human_needed`, `unparseable`, `phase_dir_not_found`) |

The three plan-index exits never read the report, so they answer even when the report's `status` is outside the closed set; every other decision reads it and fails with `verification_status_invalid` like `verification status`. The branch is derived from the same `VERIFICATION_ROUTES` table as `verification status`, not a second one.

---

## Validation Commands

Check project integrity.

```bash
# Check phase numbering, disk/roadmap sync
node gsd-tools.cjs validate consistency

# Check .planning/ integrity, optionally repair
node gsd-tools.cjs validate health [--repair] [--backfill]

# Probe context-window utilization for status-line / hook callers (v1.40.0)
node gsd-tools.cjs validate context --tokens-used <n> --context-window <n>

# Context utilization as typed JSON surface (#455)
node gsd-tools.cjs validate context --tokens-used <n> --context-window <n> --json
```

`validate health --backfill` adds the missing `MILESTONES.md` entries from the archived milestone roadmaps; it only adds.

`validate consistency`'s `warnings` entries are coded diagnostics (`{code, message, fix, repairable}`), not bare strings. A phase declared in ROADMAP.md with no directory on disk, or a directory on disk with no ROADMAP.md entry, reports under `W006`/`W007` — the same codes `validate health` uses for the identical check, since it's one enumeration with two callers, not a separate check. The four subjects unique to this command (numbering gaps in phases or plans, orphan `*-SUMMARY.md` files, plans missing `wave` frontmatter) use a new `C0NN` code range (`C001`-`C004`).

`validate context` emits a structured envelope with `utilization`, `status`
(`ok` / `warn` / `critical` at the 60 % / 70 % thresholds), and a
`suggestion` string. The same data backs `/gsd-health --context`.
Pass `--json` to receive the typed IR directly (useful in scripts and test assertions).

---

## Planning Snapshot Commands

### `planning inspect`

Emits a read-only, schema-versioned snapshot of everything `.planning/` knows,
as one JSON document. It exists so a downstream tool — a harness UI, a
mission-control view, a dashboard — can consume planning state without parsing
`ROADMAP.md` / `REQUIREMENTS.md` / `*-PLAN.md` / `*-SUMMARY.md` a second time
and drifting from gsd-core's own answers.

```bash
gsd-tools query planning inspect
gsd-tools query planning.inspect     # dotted canonical form — identical output
```

**Takes no arguments.** A stray positional or an unrecognized flag is a
fail-loud usage error, not a silently-ignored one: a caller who believed
`--phase 3` was scoping the query would otherwise receive a whole-project
snapshot presented as a scoped one.

`planning inspect` writes nothing, anywhere. It is safe to run against a
project mid-workflow.

#### The schema contract

```json
{ "schema_version": 1, "...": "..." }
```

`schema_version` is the contract. **A consumer must reject any value other than
the one it was written against** rather than best-effort-parsing a shape it does
not know. Every top-level key is always present; a key is never omitted to
signal absence, because omission is itself something callers come to depend on.

| Key | What it carries |
|-----|-----------------|
| `schema_version` | Always `1` today |
| `generated_from` | Resolved `cwd` and `.planning/` root (`null` when there is no planning root) |
| `milestone` | `version`, `name`, and the `scope` of that answer |
| `active` | `phase`, `plan`, and `status` — three distinct STATE.md facts, each scoped separately |
| `phases[]` | Per phase: completion, verification (`status`, `next_action`, and the additive `route` — see [`verification status`](#verification-status-the-verification-verdict-5118)), roadmap acceptance, UAT, `plan_count`, `summary_count`, the additive `halted_count`, plan and task rows |
| `orphan_phase_dirs[]` | Directories under `phases/` that the current milestone window does not declare |
| `incomplete_plans` | Plans with no completion record (no SUMMARY, or one with `status: blocked`; superseded plans left out; a `halted` SUMMARY counts as a record) over every directory under `phases/`, not only this milestone's: `files` (absolute PLAN paths), `unread_dirs` (linked or unreadable directories, not checked), and `report`, the same as `Incomplete: <path>` / `Not checked: <path>` lines |
| `requirements[]` | Requirement rows with mapped-phase traceability |
| `progress` | `accepted_phases`, `completed_plans` and the additive `halted_plans`, as independent fractions |
| `diagnostics[]` | Coded reasons for every non-answer above |

#### Three kinds of evidence, never folded together

Each phase reports `verification`, `roadmap_acceptance`, and `uat` **side by
side**. They are not combined into a single verdict, because they answer
different questions and can legitimately disagree — a phase can pass
verification while UAT items remain open.

`roadmap_acceptance.checkbox` is reported with `authoritative: false`. A ticked
ROADMAP checkbox is a human annotation with no machine authority: completion is
derived from disk state (a passing `*-VERIFICATION.md`), and a stale tick never
overrides it. See [Milestone window scope](#milestone-window-scope-roadmap-analyze).

#### Unknown is a real answer; nothing is inferred

Where the evidence is absent, or where two sources disagree, the value is `null`
or `"unknown"` and a coded entry in `diagnostics[]` says why. It is never
reconciled, guessed, or filled from a plausible default.

The most common case is task-scoped file provenance. A `<task>` block declares
the files it plans to touch, but `SUMMARY.md`'s `## Files Created/Modified`
section describes the **whole plan**, not an individual task. Spreading that
plan-level list across the plan's tasks would be inference, so instead:

| `provenance` | Meaning |
|---|---|
| `task_scoped` | The summary attributed files to this specific task (via a deviation block naming `Found during: Task N`) |
| `plan_scoped` | A summary exists, but only carries a plan-level file list — this task's changed files are unknown |
| `absent` | No summary exists yet |

When a task's planned and changed file sets both exist and disagree,
`agreement` is `"conflicting"` and **both lists are emitted verbatim**.

#### Percentages are withheld rather than guessed

`progress.accepted_phases`, `progress.completed_plans` and
`progress.halted_plans` are independent fractions, each
`{completed, total, percent, scope}`. `percent` is `null`
whenever `scope` is anything other than `complete` — the same rule the roadmap
and progress surfaces follow, for the same reason. See
[A non-`COMPLETE` scope withholds the percentage entirely](#a-non-complete-scope-withholds-the-percentage-entirely-3217).

`0` is a real answer under a `complete` scope and is never withheld. For
`halted_plans` that holds only while no `summary_unreadable` diagnostic stands:
a SUMMARY that could not be read counts as not halted (below).

#### Halted plans: counted as completed, flagged beside the count (#5823)

A plan that stops at a designed halt still writes a SUMMARY, with
`status: halted` in its frontmatter (#2830). That SUMMARY is a completion
record, so `summary_count` and `progress.completed_plans` keep counting the
plan, exactly as before. `hasSummary` is unchanged too: it keeps its own,
older filename pairing (below). Four additive fields report the halt:

| Field | Where | Meaning |
|---|---|---|
| `halted` | each plan row | `true` when the SUMMARY this plan's halt is read from declares `status: halted` (which SUMMARY that is, and the limits, below) |
| `blocked_by` | each plan row | The halted plan ids upstream of this plan, directly or transitively, over its `depends_on` edges; `[]` when nothing upstream halted. In or behind a `depends_on` cycle a non-halted plan names its own direct `depends_on` plans among the phase's live, canonically named plans instead, completed ones included (below) |
| `halted_count` | each phase row, beside `summary_count` | Live (non-superseded) plans whose `halted` is `true` |
| `progress.halted_plans` | beside `progress.completed_plans` | `{completed, total, percent, scope}`: Σ `halted_count` over Σ `plan_count`, under the same percent rule as the other fractions (a withheld percentage gets its own `percent_withheld` diagnostic) |

The existing `diagnostics[]` can also gain entries of two kinds from these
fields: a `percent_withheld` entry for `progress.halted_plans` whenever its
scope is not `complete`, and a `summary_unreadable` entry for each SUMMARY the
halt read finds and `readDocument` refuses, when no plan row's own SUMMARY read
had already reported it (below).

`halted` and `blocked_by` are computed the way `phase-plan-index` computes its
fields of the same name: the same SUMMARY pairing and lookup, the same halt
predicate (`isSummaryFileHalted`), the same `depends_on` resolution over the
same plans (the live, canonically named ones, in the same sorted order), and
the same propagation. These are the cases where the two commands are known to
give different answers:

- **A SUMMARY that resolves outside the planning root** (a symlink out of
  it). `phase-plan-index` reads it for its halt. `planning inspect` does not:
  it names the file in a `summary_unreadable` diagnostic, and the plan reads
  `halted: false` and blocks nothing. A SUMMARY that cannot be read at all (a
  directory with a SUMMARY's name, or a file without read permission) is not a
  difference: both commands read it as not halted, and `planning inspect` also
  names it in a `summary_unreadable` diagnostic. A SUMMARY too large for
  `planning inspect` to read whole differs the way an outside-root one does.
- **A PLAN that cannot be read, or that resolves outside the planning root.**
  `planning inspect` reports `plan_unreadable` and still reads the plan's own
  SUMMARY for its halt, but the plan's `depends_on` is unknown: its own
  `blocked_by` is `[]`, and the plans downstream of it are blocked by its own
  halt but not, through it, by one further upstream. `phase-plan-index` fails
  on an unreadable PLAN and reads one outside the root.
- **A PLAN with lone-CR (`\r`) line endings.** `planning inspect` normalizes
  line endings before it reads a document (#3707); `phase-plan-index` does not,
  so the two can read a different `depends_on` from the same file.
- **A `depends_on` cycle.** `phase-plan-index` refuses the phase while a plan is
  open. `planning
  inspect` still answers: a non-halted plan in or behind the cycle gets a
  non-empty `blocked_by` naming its own direct `depends_on` plans among the
  phase's live, canonically named plans, sorted, completed ones included (a
  plan that depends on itself names itself), so it does not read as runnable.
- **Two plan ids that differ only in case** (`A-01-PLAN.md` and
  `a-01-PLAN.md`). `phase-plan-index` refuses the phase as ambiguous. `planning
  inspect` answers: a `depends_on` token naming either plan's id, or a
  canonical id they share, resolves to the plan that sorts last, and a
  short-form token (the plan number alone, such as `01`) to the first plan in
  sort order with that plan number, which can be a third plan; an exact or
  canonical match to another plan is taken before the short form.
- **A phase directory that cannot be listed, or that resolves outside the
  planning root.** For one that cannot be listed, `phase-plan-index` throws;
  `planning inspect` reports the phase `unreadable` with no plan rows
  (`phase_scope_degraded`). When `phases/` is a symlink out of the planning
  root, the phase directories under it resolve outside the root:
  `phase-plan-index` reads such a directory and reports its plans, with their
  `halted` and `blocked_by`; `planning inspect` reports the phase `unreadable`
  with no plan rows, `complete: false`, `plan_count` and `summary_count` of
  `0` and a `halted_count` of `0` (`phase_scope_degraded`), and leaves it out
  of the `progress` numerators and totals, so the percentages are withheld
  rather than read from the outside directory. A phase directory that is itself
  a symlink, to any target (a directory, a file, a dangling or looping link),
  differs the same way: `phase-plan-index` skips it (`Phase not found`), as do `progress` (the
  phase is absent from its list and percent) and `roadmap analyze` (disk
  status `no_directory`); `planning inspect` lists it as a degraded row
  (`unreadable`, `complete: false`, counts `0`, percentages withheld) when the
  roadmap declares it, and in `orphan_phase_dirs` (with an `orphan_phase_dir`
  diagnostic) when it falls outside the current milestone window, exactly as a
  real directory outside the window is. A sentinel-named link such as
  `999-icebox` goes to `orphan_phase_dirs` whether or not the roadmap declares
  it, as a real sentinel directory does.
- **A `depends_on` token that resolves to a plan whose id is empty** (a bare
  `PLAN.md`, named by `depends_on: [""]`). `phase-plan-index` leaves that edge
  out of its wave order but keeps it in the halt propagation it runs in that
  order, so a plan behind it can read `blocked_by: []` there. `planning
  inspect` orders and propagates over the same edges: with a halted `01-01`,
  a bare `PLAN.md` depending on it, and `01-02` with `depends_on: [""]`, it
  gives `01-02` `blocked_by: ["01-01"]` where `phase-plan-index` gives `[]`.
- **A plan `phase-plan-index` does not list** (superseded, or not canonically
  named). It still gets its own `halted`, but its `blocked_by` is always `[]`,
  and, as in `phase-plan-index`, a `depends_on` token never resolves to it. (A
  token naming a superseded plan can still resolve to a live plan with the
  same canonical id.)

**Which SUMMARY `halted` reads.** Both commands take the same two steps.
First, the plan must have a completion record under the pairing rule
`summary_count` counts by, which skips a SUMMARY at `status: blocked`; a plan
without one reads `halted: false`. Second, the SUMMARY whose `status` is read
is looked up by the plan's `id`, and by its canonical id only when no SUMMARY
carries the plan's `id`. The lookup does not skip `status: blocked`, so the
file read need not be the one that gave the plan its completion record:

- A slug-named plan with a SUMMARY of its own reads that SUMMARY, whatever its
  `status`. `01-06-scaffolding-PLAN.md` with `01-06-scaffolding-SUMMARY.md` at
  `status: blocked` or `status: complete` reads `halted: false` beside a
  halted `01-06-SUMMARY.md`. With its own SUMMARY `blocked`, the plan's
  completion record comes from the bare-id SUMMARY alone, yet its own file is
  the one read.
- A slug-named plan with no SUMMARY of its own reads a SUMMARY of its
  canonical id: `01-06-scaffolding-PLAN.md` with only `01-06-SUMMARY.md` reads
  that bare-id SUMMARY, even when it was written for a superseded
  `01-06-PLAN.md`.
- When several SUMMARY files carry the id being looked up, as their own id or
  as their canonical id, the last one in directory listing order decides,
  whichever way it reads. For `01-06-PLAN.md`, a complete `01-06-SUMMARY.md`
  beside a halted `01-06-review-SUMMARY.md` reads `halted: true` (and blocks
  the plans that depend on `01-06`), and a halted `01-06-SUMMARY.md` beside a
  complete `01-06-review-SUMMARY.md` reads `halted: false`. The other file can
  be another plan's own: a halted `01-06-scaffolding-SUMMARY.md` beside a
  complete `01-06-SUMMARY.md` makes both `01-06` and `01-06-scaffolding` read
  `halted: true`, and `halted_count`, which counts plans, counts both. Neither
  command sorts the listing: it holds the phase directory's SUMMARY files and
  then those under `plans/`, each directory in the order Node lists it. On
  Unix that is filename byte order (libuv's `uv_fs_scandir` sorts the names
  with `strcmp`), so
  among the phase directory's files the one whose name sorts last is read. A
  SUMMARY under `plans/` takes part when the canonical id of its path is
  the id being looked up (`plans/01-06-01-SUMMARY-01.md` for
  `06-01-PLAN.md`), and is then read after all of them; an ordinary nested
  SUMMARY such as `plans/SUMMARY-01.md` or `plans/01-06-SUMMARY-01.md` never
  takes part. Taking part means being read in the lookup, not giving the
  completion record: a `06-01` whose one SUMMARY is
  `plans/01-06-01-SUMMARY-01.md` reads `halted: false` and is not counted in
  `summary_count`, whatever that file says. Once another SUMMARY gives the
  record, such as a `06-01-SUMMARY.md` in the phase directory, the halt is
  read from the last match as above: that nested file, unless a later match
  under `plans/` follows it.

`hasSummary` keeps its older filename pairing, so a plan in the second case
can read `hasSummary: false` with `halted: true`. Every plan counted in
`halted_count` is also counted in `summary_count`, so
`completed_plans.completed - halted_plans.completed` is the number of completed
plans not reported as halted.

**`halted: false` is meaningful only when no `summary_unreadable` diagnostic
names the same SUMMARY file.** `isSummaryFileHalted` runs only on a SUMMARY
`readDocument` has accepted (a regular file contained in the planning root);
it then opens that file again by path, as `phase-plan-index` does, and a
failure of that second read also reads as not halted, with no diagnostic. An unread
halt can also be missing from the `blocked_by` of the plans downstream of it.

That condition is necessary, not sufficient. Beyond the lookup above, the halt
reader `planning inspect` shares with `phase-plan-index` reads these SUMMARY
shapes as not halted, in both commands and with no entry in `diagnostics[]`:

- the nested layout: `plans/PLAN-01.md` with `plans/SUMMARY-01.md`, which the
  halt lookup never finds for that plan;
- a SUMMARY with lone-CR (`\r`) line endings;
- a SUMMARY whose frontmatter does not open with exactly `---` at byte 0,
  after an optional BOM: a blank line before the opening `---`, or an opening
  `--- ` with a trailing space (a CRLF line ending after the opening `---`
  still opens it);
- frontmatter that the first 64 KiB, the most the predicate reads, do not
  close with a complete `---` line (trailing spaces or tabs allowed; a CRLF
  `---` whose CR is the last byte read is not one), wherever `status` sits in
  it. Within those 64 KiB, a line of four or more dashes, or a last line that
  the limit cuts to `---` followed only by spaces or tabs, closes the
  frontmatter instead, and the SUMMARY can then read as halted;
- frontmatter that `extractFrontmatter` rejects as a whole, which then reads
  as empty: one it cannot parse, such as an unclosed `[` before or after
  `status` (it repairs some YAML errors, such as an unquoted `: ` inside a
  value, and those parse), or one with an anchor (`&a`) or alias (`*a`)
  anywhere in it;
- a `status` whose value is not a string: a sequence, flow (`status: [halted]`)
  or block (`- halted` on the line under `status:`), a mapping, or nothing;
- a `status` nested under another key rather than at the top level;
- a SUMMARY encoded as UTF-16, with or without a BOM.

With more than one top-level `status` key, the last one decides, whichever
way it reads: `status: halted` then `status: complete` reads as not halted,
and the reverse reads as halted.

#### Large payloads

Output over ~50 KB is written to a temp file and returned as
`@file:<path>`, which `gsd-tools` resolves transparently before writing to
stdout — the same channel `init` uses. Callers see JSON either way.

---

## Template Commands

Template selection and filling.

```bash
# Select summary template based on granularity
node gsd-tools.cjs template select <type>

# Fill template with variables
node gsd-tools.cjs template fill <type> --phase N [--plan M] [--name "..."] [--type execute|tdd] [--wave N] [--fields '{json}']
```

Template types for `fill`: `summary`, `plan`, `verification`

The value of `--plan` is a plan number. It starts with one to four digits, then an optional letter and optional decimal parts of one to three digits. Optional slug parts can follow. A slug part is `-` and ASCII letters or digits. The value has a maximum of 100 characters. A full plan id with nothing after it, such as `03-02`, is not correct. That form is digits, an optional letter and optional decimal parts, then `-`, two digits and an optional letter. The command adds a zero to a first number of one digit. Thus `3-hardening` becomes `03-hardening`. For example, `3`, `12A`, `01.1`, `02-hardening` and `02-3d-viewer` are correct. If `--plan` is absent or empty, the command uses `01`. For all other values, the command gives a usage error and does not write a file.

---

## Frontmatter Commands

YAML frontmatter CRUD operations on any Markdown file.

```bash
# Extract frontmatter as JSON
node gsd-tools.cjs frontmatter get <file> [--field key]

# Update single field
node gsd-tools.cjs frontmatter set <file> --field key --value jsonVal

# Merge JSON into frontmatter
node gsd-tools.cjs frontmatter merge <file> --data '{json}'

# Validate required fields
node gsd-tools.cjs frontmatter validate <file> --schema plan|summary|verification
```

`frontmatter set --field` names one top-level key; a dot is part of the name, not a path. A dotted name that is not already a key and whose prefix is an existing map (`progress.percent` beside a `progress:` map) is refused, because writing it literally would add a separate top-level `progress.percent` key and leave the nested value unchanged (#6278). The refusal is `{ "error", "code": "FRONTMATTER_DOTTED_FIELD_OVER_MAP", "field" }` on stdout and nothing is written. It is a degraded result, which exits `0` under the default `v1` exit contract and `80` (`DEGRADED`) under `--exit-contract=v2` (see [json-errors.md](json-errors.md)), so match `code` rather than the exit status. `frontmatter merge` refuses such a key in `--data` the same way and writes none of the object; it checks the document it would write, so a map added by the same `--data` counts too (`{"progress":{"percent":1},"progress.percent":2}` is refused). To change a nested value, set the whole map: `frontmatter set <file> --field progress --value '{"percent":100}'`. A dotted name is still written as one literal key when a key of that exact spelling already exists, when its prefix is absent, or when the prefix holds a scalar or a list.

---

## Run Commands

A workflow run has one record on disk. `run start` reads the typed arguments of a workflow, checks them, and writes the record. Each later call names the run id. See [ADR-7874](adr/7874-workflow-run-context.md) (#7877).

The workflows with a run are `add-backlog`, `add-phase`, `insert-phase`, `edit-phase`, `remove-phase`, `mvp-phase`, `code-review` and `sync-skills`.

```bash
# Start a run. The arguments stand after `--`, or come from a quoted heredoc.
gsd_run run start <workflow> -- <arguments>
gsd_run run start <workflow> --stdin

# Print one value, or all values
gsd_run run get --run <id> [<key>]

# Store a value that a step decided
gsd_run run set --run <id> --key <key> (--value <value> | --stdin)

# Print the command that continues the run
gsd_run run resume-command --run <id>

# Print the open runs
gsd_run run list

# End a run and remove its record
gsd_run run end --run <id>
```

`run start` prints `run`, `workflow`, `workstream`, `values`, `derived`, `resumed` and `notices`. `derived` holds `planning_root`, `roadmap_path`, `state_path`, `phase_padded`, `phase_file_prefix`, `phase_dir`, `workstream_args` and `resume_command`. These values are computed at each read and are not stored.

An argument that the workflow does not take stops the start, and no record is written. Examples are an unknown flag, a flag without a value, a second word after a phase number, and a missing argument. The message holds the usage line.

In a workflow with a description (`add-backlog`, `add-phase` and `insert-phase`), `--run` is a flag only when a run id follows it. Other text after `--run` is part of the description. The resume command holds `--ws <name>` when the run has a workstream.

A phase folder name must not hold a quote, a backtick, `$`, a backslash or a control character. `scaffold phase-dir`, `phase.add` and `phase.insert` refuse such a phase id or `project_code` and make no folder. `init phase-op` and `init plan-phase` refuse it before they name a new folder in `expected_phase_dir`. A run refuses an existing folder with such a name.

The record is in `runs/` of the planning folder, or of the workstream. Git ignores the folder. `run start` removes a record that did not change for 30 days. `run end` and `run start` also remove the file that `quick-batch merge-manifest` writes beside the record. When `run end` cannot remove that file, it removes the record, and `left` names the file.

`run start` and `run list` refuse a global `--run`: for `run start`, a run id belongs in the text of the arguments. `--run <id>` is a global flag of each other verb. The verb then acts on the workstream of the run, and `--ws` with a different name is refused. In each argument, `@run:<key>` becomes the value of the run, one time. An unknown key stops the call. Without `--run`, nothing is replaced.

### Code review and skill sync

These verbs read the arguments from the record of a `code-review` or `sync-skills` run (#7878). The workflows `code-review` and `code-review --fix` use the `code-review` run.

```bash
# Print the fields of the review, with the values of the reviewer and fixer prompts
gsd_run query init.code-review --run <id>

# Print the file scope, the depth and the next action
gsd_run query review.scope --run <id>

# Send the scope to the external reviewers of the run
gsd_run review-lane dispatch-step --run <id>

# Archive the last pass and print the id seed, right before the reviewer
gsd_run query review.start --run <id>

# Print the structural findings of fallow (runs fallow)
gsd_exec query review.structural-findings --run <id>

# Check and commit REVIEW.md, and print the summary
gsd_run query review.accept --run <id>

# Start a fix pass, step the --auto loop, and finish the fix
gsd_run query review.fix-start --run <id>
gsd_run query review.fix-loop --run <id> [--after review|fix]
gsd_run query review.fix-finish --run <id> [--agent-failed]

# Remove the reviewer evidence of the review of the run
gsd_run lane-evidence-clear --run <id>

# Sync the skills of a runtime to itself
gsd_run skills-sync --run <id>
```

`review.scope` prints `action` (`review`, `stop` or `fix`), `source`, `base`, `files`, `files_note`, `depth`, `finish_owed` and `messages`. In the top folder of the checkout, `files` holds names that are relative to that folder. In another folder, it holds full paths. A depth rule can name a file from that folder or from the project folder. The `init.code-review --run` answer also holds `finish_owed`. It exits with 69 when no file is in the scope, the scope of the phase cannot be read and no `--files` value is given. With `--fix` and a `REVIEW.md`, it answers `fix` then. Call it before `dispatch-step --run`.

The verb leaves planning files out of the scope and names each one. It reads the place of a file as it was looked up, below the checkout or the project. A file of your home folder that a `SUMMARY.md` names is listed with its full path in `REVIEW.md`.

A `--files` entry that is outside the repository is not in the scope. When no entry is left, the verb stops.

`review.structural-findings` takes `fallow` from `node_modules/.bin` of the project, then from the same place in the main checkout, then from `PATH`. It searches the main checkout only when the git folder of that checkout lists the worktree. It never runs a program that is inside a linked worktree of a repository, or that a link in such a worktree leads to. It names each one that it does not use.

`review.fix-start` stores the step of the fix. A second call of the run takes it up, with `resumed` true, and does not run an agent whose result is there. It answers `ended` when the fix has ended, with `finished` true after the finish. A fix that was started stays owed until `review.fix-finish`. While it is owed, `review.start` refuses and changes nothing. After the finish, `review.start` removes the stored step, because a new review starts a new loop.

`review.fix-loop` names the agent that the loop waits for in `action` (`review`, `fix` or `done`). Give `--after` with the agent that returned. A call that does not name the awaited agent changes nothing. In the first pass, the fixer is the awaited agent also without `--after`. The loop ends after three review passes.

With `--auto`, `review.fix-finish` shows a partial result when a pass did not get the result of its agent. After a finish, `review.fix-start` answers `ended`, and a second finish changes no file, makes no commit and shows the result again. A finish that was cut off stays owed until a finish ends. A report with the same bytes as the report of an earlier run does not count as the report of the pass. After a finish with `--agent-failed`, `review.fix-start` starts the first pass again. `review.fix-loop` and `review.fix-finish` refuse while the earlier report is not moved aside.

When no fix was started, `review.fix-loop` and `review.fix-finish` say so and change nothing. `review.fix-loop` refuses after a finish with `--agent-failed`, and names `review.fix-start`.

Give `review.fix-finish --agent-failed` when the first fixer failed. The verb then makes no commit and keeps the `.iterN.md` backups. It shows no summary of success. With no `REVIEW-FIX.md`, the verb prints a warning and exits with 0, so that the run can be ended.

`review.accept`, `review.fix-loop` and `review.fix-finish` refuse a report that is a link. A configuration that cannot be read ends a review verb.

`skills-sync` refuses a sync from one runtime to a different runtime (#3025). Use the installer for the other runtime. It fails when the skills folder of the runtime does not exist.

### check phase-not-started

```bash
# Answer if a command may convert a phase
gsd_run query check phase-not-started <phase> [--force]
```

The verb prints `block`, `phase`, `status` (`not_started`, `in_progress` or `completed`), `disk_status`, `forced` and `message`. A phase with plans or with a complete verification is blocked without `--force`. The disk status alone decides. With `--run`, the `force` value of the run applies.

The verb answers three questions in this order:

1. **Which phase?** The section of ROADMAP.md that `roadmap get-phase` finds for the typed text. The number in that section is the phase from then on. Without a section, the typed text is the phase.
2. **Which folders?** Only a folder that belongs to this phase counts.
   - A regular file never counts.
   - A live folder that matches the number counts. A folder whose own id is the id of another section belongs to that section.
   - The milestone heading of the section says which milestone it belongs to. When the details stand under no milestone heading of their own, the milestone lists decide. A list of the current milestone makes the section current. A range such as `Phases 1-4` in a list of a version lists each whole phase from 1 to 4, and the decimal phases between them; 4.1 is listed only by a list that reaches it, such as `Phases 1-4.1`. `Phase 5` in such a list lists phase 5. A version line holds at most one list, directly after a dash with a space before it, an opening bracket, a colon or a comma; a list outside brackets goes before one inside them. A single number that a word follows, and a phase that other text mentions, are not listed; a range as the first item after `Phases` counts whatever follows it. A number with another character on it, such as `1/4` or `1%`, is not a phase.
   - When the current milestone names no phase, it lists each open entry (`- [ ]`) that no milestone heading or bullet holds.
   - For a section of another milestone, the archive of its version counts. Without a known version, all archives count, the dated and the workstream archives included.
   - For a section of the current milestone, only the archive of exactly the current version counts. A roadmap without a milestone section or list has only current sections.
   - Without a section, no archive counts.
3. **Which status?** The disk status of each folder that counts. The most advanced status wins. Without a folder, `disk_status` is `no_directory`.

The exit status is `69` when an answer is not possible, and `message` names what to repair: ROADMAP.md is missing or cannot be read, a folder cannot be listed or read, a matching name is a link, or two live folders have the same number. `--force` does not open this answer.

Limit: a shipped phase with an open box in a plain list that nobody rewrote looks like a restarted number when the current milestone names no phase in a form that is read, so its archive does not count. Write the list as `Phases 5-6` after a dash, a colon or a bracket.

---

## Scaffold Commands

Create pre-structured files and directories.

```bash
# Create CONTEXT.md template
node gsd-tools.cjs scaffold context --phase N

# Create UAT.md template
node gsd-tools.cjs scaffold uat --phase N

# Create VERIFICATION.md template
node gsd-tools.cjs scaffold verification --phase N

# Create phase directory
node gsd-tools.cjs scaffold phase-dir --phase N --name "phase name"

# The same, and also write `.gitkeep` in it
node gsd-tools.cjs scaffold phase-dir --phase N --name "phase name" --gitkeep
```

The verification scaffold omits frontmatter `status` until the verifier writes a verdict
(`passed`, `gaps_found`, or `human_needed`). `verification status` therefore reports the
fresh scaffold as `missing` and routes to `execute-phase`; phase completion stays blocked
until verification passes. The UAT scaffold retains its blocking `status: pending`.

---

## Init Commands (Compound Context Loading)

Load all context needed for a specific workflow in one call. Returns JSON with project info, config, state, and workflow-specific data. `init onboard [--fast] [--text]` reports brownfield signals, planning-doc candidates, codebase-map completeness, fast-map readiness, text-mode routing, partial planning state, and onboarding summary status for `/gsd-onboard`.

```bash
node gsd-tools.cjs init execute-phase <phase>
node gsd-tools.cjs init plan-phase <phase>
node gsd-tools.cjs init new-project
node gsd-tools.cjs init new-milestone
node gsd-tools.cjs init onboard [--fast] [--text]
node gsd-tools.cjs init quick <description>
node gsd-tools.cjs init quick --resume <slug>
node gsd-tools.cjs init resume
node gsd-tools.cjs init verify-work <phase>
node gsd-tools.cjs init phase-op <phase>
node gsd-tools.cjs init code-review <phase> [--fix]
node gsd-tools.cjs init review <phase>
node gsd-tools.cjs init discuss-phase-assumptions <phase> [--auto]
node gsd-tools.cjs init todos [area]
node gsd-tools.cjs init milestone-op
node gsd-tools.cjs init map-codebase
node gsd-tools.cjs init progress
node gsd-tools.cjs init manager
node gsd-tools.cjs init complete-milestone
node gsd-tools.cjs init autonomous [--converge] [--cross-ai]
node gsd-tools.cjs init docs-update
node gsd-tools.cjs init update [--next] [--rc]
node gsd-tools.cjs init transition

# Workstream-scoped init (`--ws` flag)
node gsd-tools.cjs init execute-phase <phase> --ws <name>
node gsd-tools.cjs init plan-phase <phase> --ws <name>
```

**Flags and the remaining verbs.** Each phase verb takes `<phase>` as a word or as `--phase <N>` / `--phase=<N>`. Naming two different phases in one call is refused, two `--phase` flags with different values included, and the same holds for the `state` verbs that take `--phase`, for `audit-open acknowledge`, for `phases list` and for the `--after` of `state add-roadmap-evolution`; two spellings of one plain numeric phase (`3` and `03`, `3.1` and `03.1`, `12a` and `12A`) are accepted (every other pair, `CK-01` and `CK-1`, `3.1` and `3.01`, or `3` and `003` included, is two phases unless the text is equal; only the leading number is padded, to two digits), and the value handed on is the last `--phase`, else the word, as typed. `init todos` takes an area the same way, compared as text. Most of the other flags only select sections of the workflow's `section_manifest`.

| Command | What it does |
|---|---|
| `init execute-phase <phase> [--phase <N>] [--wave <N>] [--tdd] [--validate]` | `--wave` selects the partial-wave section (the workflow, not this command, reads the number). `--tdd` sets `tdd_mode`. `--validate` adds `state_validation_ran` and `state_warnings` (plan count in STATE.md against disk). |
| `init plan-phase <phase> [--phase <N>] [--tdd] [--validate] [--granularity <value>] [--prd <path>] [--ingest <path>] [--research-phase <N>] [--reviews] [--chunked] [--skip-prior-verify-commands]` | `--tdd` and `--validate` as above. `--granularity` overrides the planning granularity; an invalid value is refused. `--prd`, `--ingest`, `--research-phase`, `--reviews` and `--chunked` select the matching sections. `--skip-prior-verify-commands` leaves `prior_verify_commands` empty, and `prior_verify_commands_read_error` says so. |
| `init verify-work <phase> [--phase <N>]` | The context for `/gsd-verify-work`. |
| `init phase-op <phase> [--phase <N>]` | The context shared by the phase operations. |
| `init review <phase> [--phase <N>]` | The context for `/gsd-review`. |
| `init code-review <phase> [--phase <N>] [--fix]` | The context for `/gsd-code-review`. |
| `init discuss-phase-assumptions <phase> [--phase <N>] [--auto]` | The context for the assumptions mode of discuss-phase. |
| `init todos [area] [--phase <area>]` | Pending todos, filtered to one area when given. |
| `init new-project [--auto]` | `--auto` selects the auto-mode sections. |
| `init new-milestone [--reset-phase-numbers]` | `--reset-phase-numbers` selects the phase-number reset safety section. |
| `init progress [--forensic]` | `--forensic` selects the forensic audit section. |
| `init quick <description> [--discuss] [--research] [--validate] [--full]` | The context for a quick task. `--full` implies the other three. |
| `init quick-batch [--research] [--validate] [--resume <id>]` | Model profiles, the quick and quick-batches directories and roadmap existence. It allocates no batch; `quick-batch create` does. `--resume <id>` reads the batch where it is and uses the modes it stores. |
| `init debug [--diagnose]` | `debug_dir`, `debugger_model`, `tdd_mode`, and `diagnose: true` when the flag is passed. |
| `init ingest-docs` | Whether PROJECT.md and `.planning/` exist, the git state, and the paths the ingest agents write to. |
| `init new-workspace` | The default workspace base (`~/gsd-workspaces`), the child git repositories and whether `git worktree` is available. |
| `init list-workspaces` | Every directory under the workspace base that has a `WORKSPACE.md`, with its repository count and strategy. |
| `init remove-workspace <name>` | That workspace's repositories and which of them have uncommitted changes. It removes nothing. |

**Verbs of a quick, fast or quick-batch run** (#7888). With `--run <id>`, a verb takes what it needs from the run record.

| Command | What it does |
|---|---|
| `init quick --run <id>`, `init quick-batch --run <id>` | Also print `modes`, `state_path`, `project_path`, `quick_dir_rel`, `use_worktrees`, `runtime`, `submodule_paths`, and `resume_stage` (quick: `unplanned`, `execute`, `unrunnable`, `record`, `done`) or `capacity` (quick-batch). A quick result has a `resume` key, and skips annotated hooks, only for `resume <slug>` or a continued run with a plan. |
| `loop render-hooks <point> --context quick --run <id>` | Takes the quick id and the modes from the run. For a run that skips annotated hooks, `activeHooks` is empty and `skipped` is `resumed-run`. `--quick` and `--quick-modes` are refused. |
| `quick-tasks-task-json --run <id>` | Takes the quick id, the modes and the description from the run. It reads no stdin. A resumed run or an existing file writes nothing. `--quick-id` and `--quick-modes` are refused. |
| `quick-batch create --run <id>` | Creates the batch from the tasks and modes of the run, and stores `batch_id`. A second call gives the same batch. |
| `quick-batch complete\|update\|resume\|effective-concurrency --run <id>` | Take the batch id and `--jobs` from the run. `complete` needs only `--quick-id` and `--commit`. |
| `quick-batch item (--run <id> \| --batch <id>) --quick-id <id>` | Prints `quick_id`, `description`, `slug` and `item_dir`. |
| `quick-batch merge-manifest (--run <id> \| --batch <id>) --eligible <json-ids>` | Writes the cleanup manifest of one merge wave. Prints `manifest_path` and `missing`. With `--run` the file lies beside the run record; without it, in a folder of its own that the caller removes with the file. |
| `query commit <message> --run <id> --files <path>...` | From a shell in a configured `planning.sub_repos` folder, commits in the project folder. With no git there, prints `reason: skipped_no_git_in_project_folder` and exits 0. A `.git` folder without `HEAD` counts as no git. `--project-dir` wins. Commits nothing when git does not answer in the repository of your shell. `commit-changes`, `commit-plan` and `query commit` also commit nothing when their commit holds files of a listed sub-repo that does not answer. A folder in the list that is not there does not answer. In a checkout that does not hold the project folder (a linked worktree, or a repository of its own), a listed name counts at two places: the listed folder, when it lies inside that checkout; and the folder of that name in the checkout, at the place that the project folder has in its own checkout. The second does not answer only when it has a `.git` entry and git does not answer there. When `planning.sub_repos` cannot be read, `query commit` checks no listed sub-repo: it commits and prints a warning on stderr. |
| `check dispatch-gate [--phase <key>] [--single-agent] [--host-only] [--commit-paths <path>...]` | With `--host-only` the verdict says only if the host can dispatch: no record and no base check. One verdict for a dispatch: `isolation`, `use_worktrees`, `harness_flag`, `block`, `reason`, `messages`. It writes the isolation record. A blocked verdict has the reason `no_isolation_primitive`, `isolation_unreadable` or `record_not_written`. |
| `git work-branch <name>` | Switches to the branch, or creates it from `origin/<default>`. Prints `warnings` with the codes `uncommitted_changes`, `fetch_failed_local_copy` and `default_ahead`. A configured `git.base_branch` is the default branch. Else git detects it in the checkout in which the verb acts. Refuses with `branch_base_unavailable` or `base_branch_unverified`. |
| `git commit-changes <message>` | Commits all changes. `work-branch`, `commit-changes` and `commit-plan` do nothing when git does not answer in the repository of your shell. In a repository that is neither the project folder's nor a listed one they act there, and print its `folder`. They also do nothing when `planning.sub_repos` cannot be read, or when git reports a top level for your shell that does not contain your shell or is not of its repository (`core.worktree`). `.planning/` stays out when `commit_docs` is false. `commit-changes`, `commit-plan` and `query commit` also commit nothing when their commit holds files of a listed sub-repo that does not answer. |
| `git commit-plan <message> --plan <path> [--also <path>]...` | Commits a plan and its companion files. Leaves out an untracked ignored file, and each file behind a link. Another tracked file that changed is committed. Prints `committed`, `plan_commit`, `plan_parent`, `plan_in_commit`. A failed commit is refused with `plan_commit_failed`. |

Limits of `planning.sub_repos` for the commit verbs:

- GSD reads `\` in a name as `/`. Thus, you cannot list a folder with a name that has a `\`.
- A listed folder can be in a repository that is not listed, for example `pk/app` in `pk`. From a shell in `pk`, GSD uses `pk` as the project folder and reads no list. Thus, GSD does not check the listed sub-repos there. Also list `pk`.
- The project folder can be a sub-folder of its repository with an untracked `.planning/`. GSD then does not find the project folder from a linked worktree and reads no list there. Thus, GSD does not check the listed sub-repos there.
- A listed name can be missing. In a linked worktree that does not hold the project folder, `git commit-changes` then commits the removal of the tracked files below that name. In a checkout that holds the project folder, GSD refuses that commit.
- A linked worktree can have the project folder at another place than the main checkout, for example after a rename. If that worktree does not hold `.planning/`, GSD does not check the listed sub-repos there.

A `quick-batch` refusal has one of the reasons `invalid_batch_modes`, `batch_corrupt`, `batch_modes_conflict`, `batch_scope_conflict`, `batch_not_found`, `lock_unavailable` or `usage`. Without `--run`, `resume`, `update` and `complete`
report a missing batch as `usage`.

**Phase resolution in the phase verbs** (ADR-7241): `execute-phase`, `plan-phase`, `verify-work`, `phase-op`, `code-review`, `review` and `discuss-phase-assumptions` resolve `<phase>` through the phase locator's resolver, the same one every other phase-reading command uses:

| What the reference matches | `phase_found` | `phase_dir` | Notes |
|---|---|---|---|
| One directory in `.planning/phases/` | `true` | that directory | Wins over any archive. `phase_name` is the ROADMAP name, else the directory name. |
| Several directories in `.planning/phases/` | `false` | `null` | `ambiguous_matches` lists the directory names. |
| No active directory; one archived directory; the current ROADMAP does not list the phase | `true` | the archived directory | Flat `milestones/vX.Y-phases/` and `milestones/ws-*/phases/` archives are both searched. |
| No active directory; directories in more than one archive (or several in one) | `false` | `null` | `ambiguous_matches` lists their project-relative paths. The newest archive is not chosen for you. |
| No active directory; the current ROADMAP lists the phase | `true` | `null` | The phase is not created yet, even if an earlier milestone's archive used the same number. |
| A reference with another project's code (`OTHER-01` when `project_code` is `PROJ`) | `false` unless a directory or ROADMAP heading names `OTHER-01` exactly | `null` | Never falls back to the bare number. |

`review` has no `phase_found` key; it reports `phase_dir: null` and `ambiguous_matches` the same way. `phase-op` keeps its short ambiguity payload (`phase_found`, `phase_dir`, `phase_number`, `phase_name`, `ambiguous_matches`, `warning`). The other verbs keep their full payload and add `ambiguous_matches`. Commands that need a directory, such as `phase list-plans`, `phase complete` and `scaffold`, treat an ambiguous phase as not found and never act on the project root. The ROADMAP row does not apply to them: an archived directory the current ROADMAP lists still resolves for those commands.

**Large payload handling:** When output exceeds ~50KB, the CLI writes to a temp file and returns `@file:<temporary directory>/<folder>/gsd-XXXXX.json`. `<folder>` is `gsd-<uid>` when that folder is private, then `gsd`, then a new `gsd-<uid>`. A private folder is a real folder of the current user that other users cannot write to. Workflows check for the `@file:` prefix and read from disk:

```bash
INIT=$(node gsd-tools.cjs init execute-phase "1")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
```

---

## Milestone Commands

```bash
# Archive milestone
node gsd-tools.cjs milestone complete <version> (--confirm | --dry-run) [--name <name>] [--no-archive-phases] [--force] [--archive-quick] [--release-map <file>]

# Archive .planning/quick/* into milestones/<version>-quick/ WITHOUT the milestone complete close-out (#2142)
node gsd-tools.cjs milestone archive-quick <version> [--dry-run]

# Route the milestone-end step from the audit file: audit | gap-closure | close (#6724)
node gsd-tools.cjs milestone next-step <version>

# Preflight, then create annotated release tags per sub-repo (#5705)
node gsd-tools.cjs milestone release-tags --map <file.json> [--dry-run]

# Mark requirements as complete
node gsd-tools.cjs requirements mark-complete <ids>
# Accepts: REQ-01,REQ-02 or REQ-01 REQ-02 or [REQ-01, REQ-02]
# Report: an ID whose traceability row exists but whose Status is not advanceable (e.g. `Blocked`) is listed in `status_refused` as `{requirement, status}`, not in `not_found` (#6651); a blank Status cell is reported as an empty string; an ID that matches more than one row of a table whose first column competes with its `Requirement` column is not written and is listed with `status` `""` and `reason` `"ambiguous requirement row"`

# Revert requirements a failed phase completed (gaps_found): checkbox [x] -> [ ] and row Complete -> Gaps Found
node gsd-tools.cjs requirements revert-phase <ids>
# Report: `reverted`, `unchanged`, `refused`. An ID that matches more than one row of a table whose first column competes with its `Requirement` column is not reverted: its checkbox and row stay as they were and it is listed in `refused` as `{requirement, reason}` with `reason` `"ambiguous requirement row"` (#6651)
```

**`milestone complete` flags**

| Flag | Description |
|------|-------------|
| `<version>` | Milestone version label to archive (e.g. `v1.0`). |
| `--confirm` | **Required to mutate (#3726).** The archive is irreversible — ROADMAP.md/REQUIREMENTS.md archived, phase directories MOVED, STATE.md rewritten — so without this flag the command refuses and changes nothing (exit 1, with a message naming both `--confirm` and `--dry-run`). Not implied by `--force`, which only overrides the guards below. |
| `--name <name>` | Display name for the MILESTONES.md entry. Defaults to `<version>`. |
| `--archive-phases` | Move phase directories into `.planning/milestones/<version>-phases/`. This is the default, so the flag only states it explicitly; `--no-archive-phases` is the inverse. |
| `--no-archive-phases` | Leave phase directories in place instead of moving them into `.planning/milestones/<version>-phases/`. |
| `--archive-quick` | Opt-in (default OFF, #2142): also move every directory under `.planning/quick/` into `.planning/milestones/<version>-quick/`, (re)write that archive directory's `README.md` index, and clear STATE.md's `### Quick Tasks Completed` table rows. See "`milestone archive-quick`" below for the narrower standalone form and the full behavior. |
| `--release-map <file>` | Opt-in (#5706): archive a per-repository release map. `<file>` is a JSON array of `{ repo, release, reference, environment, status, tag }` entries (fields and limits in [Per-repository release mapping](CONFIGURATION.md#per-repository-release-mapping)). The map is validated before anything is written; any problem fails the command with every error listed and changes nothing. On success the map is written to `.planning/milestones/<version>-RELEASE-MAP.json`, a `**Release mapping:**` table is added to the MILESTONES.md entry, and the JSON result carries `release_map: { path, entries }`. The file must be a regular file of at most 1 MiB. A later run for the same version never overwrites an archived map that differs. Without the flag, output and files are unchanged. |
| `--force` | Override the unstarted-phase guard (see below). |
| `--dry-run` | Print the archive plan (roadmap, requirements, phases, and — when `--archive-quick` is also passed — quick-task dirs to move) without mutating anything. With `--release-map`, the map is validated and reported under `would_archive.release_map`. |

**Operator lines in `## Current Position` (#6174).** The close-out resets `## Current Position` to its four template lines. Every line in that section the reset does not rewrite (all but the first `Phase`, `Plan`, `Status`, `Last activity` and `Progress`) is moved, once and in its original order, to the top of `## Accumulated Context` (created when missing), and the JSON result lists them under `moved_current_position_lines` (absent when nothing moved). `state milestone-switch` treats them identically; its entry above says which lines the reset rewrites and how a moved line that still reads as a field is written.

**Unstarted-phase guard.** Before archiving, the command scans the ROADMAP scoped for `<version>` and refuses if any `### Phase N:` heading in that slice has no matching phase directory on disk (`disk_status: no_directory`). Phase 0 (pre-milestone) and Phase 999 (backlog) sentinels are excluded. The guard runs whenever `--force` is absent, independent of `STATE.md`'s `milestone:` field — if that field is present but does not match `<version>`, a WARNING naming both values is emitted to stderr and the scan still runs (#2946). Pass `--force --confirm` to override (`--confirm` is required for any mutating run — #3726; `--force` alone does not imply it).

**Sentinel directories are never archived.** The phase-directory move performed when `--no-archive-phases` is absent is now filtered through the same canonical sentinel predicate as `phases list` and `phases clear`: `999.*` (backlog) and `0-*` (pre-milestone) directories are left in place rather than moved into `.planning/milestones/<version>-phases/`. Previously this path was scoped only by the milestone window, with no sentinel filter, so a sentinel directory sitting inside the window could be archived along with the milestone's real phases.

**`milestone archive-quick` (#2142 escalation)**

A narrower sibling of `milestone complete --archive-quick`, for callers that need to sweep `.planning/quick/*` WITHOUT the full milestone close-out — chiefly `gsd-core/workflows/cleanup.md`, which runs against milestones that are typically already completed.

| Flag | Description |
|------|-------------|
| `<version>` | Milestone version label to archive quick-task directories under (e.g. `v1.0`). Same validation as `milestone complete`'s `<version>` — letters/digits/`.`/`-`/`_` only, no path separators or `..`. |
| `--dry-run` | List what would move (`would_archive`) without mutating anything. |

It moves every directory under `.planning/quick/` into `.planning/milestones/<version>-quick/`, (re)writes that archive directory's `README.md` index, and clears STATE.md's `### Quick Tasks Completed` table rows — the same move/index/reset logic `milestone complete --archive-quick` uses. Unlike `milestone complete`, it never archives `ROADMAP.md`/`REQUIREMENTS.md`, never writes a `MILESTONES.md` entry, and runs neither the unstarted-phase guard nor the milestone-window refusal — so, unlike `milestone complete --archive-quick`, it can be safely re-run against an already-completed milestone. JSON result: `{ version, archived, entries, archive_dir, state_updated, warnings }`.

`milestone archive-quick` is a second subcommand of `milestone` (alongside `complete`) — it is not a separate top-level command.

**`milestone next-step` (#6724)**

The one rule for what follows when every phase of a milestone is complete; `transition`, `next`, `progress` and `execute-plan` all read it instead of naming `complete-milestone` themselves. It reads `v<version>-MILESTONE-AUDIT.md` under the active planning root (`--ws` scopes it to a workstream) and answers `{ ok, version, route, next_command, next_action, audit_status, audit_reason?, stale_artifact?, tech_debt_items?, tech_debt_omitted? }`:

| Audit state | `route` | `next_command` |
|-------------|---------|----------------|
| no audit file, no parseable `status:`, an unknown status, or a stale audit | `audit` | `audit-milestone <version>` |
| `status: gaps_found` | `gap-closure` | `phase --insert` (insert closure phases, then the standard chain) |
| `status: passed` | `close` | `complete-milestone <version>` |
| `status: tech_debt` | `close` | `complete-milestone <version>`; `next_action` and `tech_debt_items` name the items to acknowledge |

An audit is stale when it has no parseable `audited:` timestamp, an `audited:` later than now (`audit_reason: future_audited`), or any `*-VERIFICATION.md` or `*-SUMMARY.md` under a phase directory has a modification time after `audited:` (equal is fresh). `audited:` is read as UTC: a zoned ISO-8601 datetime is that instant, a datetime with no zone is UTC, and a date-only value is the start of that UTC day, so any phase artifact from that day makes it stale (`/gsd-audit-milestone` writes a full timestamp). A date or time that does not exist (`2026-02-30`, `24:00`) is no `audited:` and routes to the audit; it is never rolled over to another instant. `tech_debt` items are neutralized before they reach `next_action` and `tech_debt_items`: each becomes one line (control characters become spaces), invisible, bidi and Unicode tag-block characters are removed (every default-ignorable code point except the variation selectors U+FE00-FE0F and U+E0100-E01EF, plus U+2028, U+2029, U+202F, plus a variation selector that follows an ASCII character other than 0-9, `#` or `*`; a variation selector after a non-ASCII character or after 0-9, `#` or `*` is kept, as are the England, Scotland and Wales flags), role tags and bracketed system-role markers are defused by the shared prompt sanitizer, and `<` and `>` become entities. An item is capped at 200 UTF-16 code units before entity-encoding (a longer one ends in `…` at exactly 200 units, or at 199 when the cut would split a surrogate pair such as an emoji) and at most 25 items are listed; `tech_debt_omitted` counts the rest and `next_action` ends `; +N more (see the tech_debt list in <audit file>)`. The query fails toward the audit and never throws: an IO failure answers `ok: false`, `error` and `route: audit`. It does not change what `complete-milestone` checks or the autonomous flow. Use `--pick route` or `--pick next_command` to read one field.

**`milestone release-tags` (#5705)**

Creates one annotated git tag per repository listed in `sub_repos`. `--map` points at a JSON file (at most 1 MiB) holding an array of at most 256 entries (`skip` entries count toward the limit): `{ "repo": "api", "tag": "v1.2.0", "ref": "HEAD", "message": "...", "skip": false }`. `repo` must be listed in `sub_repos` (a leading `./` and trailing `/` are ignored; absolute paths, `..` segments and backslash variants are rejected). `ref` defaults to `HEAD`; `message` defaults to the tag name; `skip: true` reports the repo as skipped without touching it.

Every entry is validated before the first tag is written, so a predictable failure creates nothing anywhere. A tag that already exists at the requested commit is reported `already_tagged` (re-running the same map is safe); a tag at a different commit is a `tag_conflict` and is never overwritten. `--dry-run` runs the validation only and reports `would_create`. Nothing is pushed.

Tag creation is not transactional across repositories. If a write fails after earlier ones succeeded, the remaining repositories are still attempted, `created` lists every `repo:tag` already written, and the command exits non-zero; re-run the same map to retry only the failed ones.

JSON result: `{ ok, phase, repos, created, errors }`. `phase` is `preflight` (validation failed), `dry_run` or `apply`. `repos` is keyed by repo path (`repo:tag` when one repo receives two tags); each value has `status` (`created`, `already_tagged`, `skipped`, `would_create`, `failed`, `error`) plus `tag`, `commit`, and on failure `reason`, `error`, `existing_commit`, `requested_commit`. Reason codes: `no_sub_repos`, `invalid_request`, `too_many_entries`, `repo_not_configured`, `repo_path_invalid`, `repo_missing`, `not_a_git_repo`, `tag_invalid`, `ref_unresolved`, `tag_conflict`, `duplicate_entry`, `git_timeout`, `tag_create_failed`.

---

## Agent Skills

Emit the skill block for a given agent type.

```bash
# Emit raw XML skill block (default — safe for shell expansion)
node gsd-tools.cjs agent-skills <agent-type>

# Emit typed JSON surface (#455) — { agent_type, block, skills_count, warnings, configured, reason, source, degraded }
node gsd-tools.cjs agent-skills <agent-type> --json

# Configured skills only (#5122): the agent's own self-load, never the persona fallback served to orchestrator-side injection
node gsd-tools.cjs agent-skills <agent-type> --skills-only
```

The `--json` flag returns a typed IR object suitable for structured consumption and test assertions, while the default (no flag) preserves the raw XML output that workflow shell expansions rely on.

**`--json` field reference** (as of #1415, Resolution Provenance P2):

| Field | Type | Description |
|---|---|---|
| `agent_type` | `string` | The agent type that was queried. |
| `block` | `string` | The `<agent_skills>` XML block, or `""` when empty. |
| `skills_count` | `number` | Number of skill paths configured for this agent type. |
| `warnings` | `string[]` | Per-path warnings for skills that were skipped (missing `SKILL.md`, unsafe path, etc.). Empty when all configured paths resolved. |
| `configured` | `boolean` | `true` when the agent type appears in `agent_skills` in the config; `false` when the key is absent entirely. |
| `reason` | `string` | Resolution reason: `"resolved"` (block non-empty), `"not_configured"` (agent not in `agent_skills` — silent), `"configured_empty"` (configured but paths list is empty — emits stderr WARNING), `"configured_unresolved"` (configured with paths but all failed to resolve — emits stderr WARNING). |
| `source` | `string` | Config provenance: `"root"` (`.planning/config.json`), `"workstream"` (workstream-scoped config), `"global-defaults"` (`~/.gsd/defaults.json`), `"builtin-defaults"` (no project config). |
| `degraded` | `boolean` | `true` when a workstream was requested but its config.json was absent and the command fell back to root config; `false` otherwise. |

The command anchors to the project root via `findProjectRoot` before loading config, so invoking it from a descendant subdirectory resolves the same config as the project root.

---

## Skill Manifest

Pre-compute and cache skill discovery for faster command loading.

```bash
# Print the manifest of every skill root (project, global and legacy)
node gsd-tools.cjs skill-manifest

# Also write it to skill-manifest.json in the planning directory (when that directory exists)
node gsd-tools.cjs skill-manifest --write

# List one directory only: this is what the project-skills discovery step runs per directory
node gsd-tools.cjs skill-manifest --skills-dir .claude/skills
```

Each entry carries the skill's `name`, `description`, `triggers`, `path` and `file_path` from its `SKILL.md` frontmatter. The body is not emitted, apart from lines that start `TRIGGER when:`, which are collected into `triggers`; `description` and `triggers` are not length-limited. Within one directory a skill is keyed by its frontmatter `name`: two skill folders that declare the same `name` are listed once. A skill directory that is a symlink is listed; a dangling link or a link to a file is skipped. A skill with no usable `description` (missing key, unparseable or unterminated frontmatter) is listed with `description: ""`. `--skills-dir` replaces the default roots with that one directory (scope `custom`); a directory that does not exist is reported with `present: false`.

Returns JSON mapping of all available GSD skills with their metadata (name, description, file path, argument hints). Used by the installer and session-start hooks to avoid repeated filesystem scans.

---

## Drift Guard, Workstream, UAT, Todo and Stats Verbs

These verbs run as `node gsd-tools.cjs <verb>` or `node gsd-tools.cjs query <verb>`; the dotted manifest name (`workstream.status`) and the spaced form (`workstream status`) are interchangeable where both are listed. Output is JSON unless stated; the [global flags](#command-flags-and-the-cli-surface-manifest) apply.

### `drift-guard authority`

Prints the effective source-grounding authority for plan review, one of `grep`, `intel`, `treesitter`, `lsp`, `scip`. The configured value is `plan_review.source_grounding_authority` in `config.json` (default `grep`; an unknown value is an error naming the valid ones). A configured `grep` is upgraded to `intel` when `intel.enabled` is `true`; every other configured value is returned unchanged. Takes no flags.

### `drift-guard severity --status <status> [--authority <authority>]`

Classifies one source-grounding verdict. `--status` is required and is one of `VERIFIED`, `MISSING`, `AMBIGUOUS`, `UNCHECKABLE`; `--authority` defaults to the effective authority above. Output: `{severity, hardBlock}`.

| Status | Authority | Severity | `hardBlock` |
|--------|-----------|----------|-------------|
| `VERIFIED` | any | `none` | `false` |
| `MISSING` | `lsp` or `scip` | `HIGH` | `true` |
| `MISSING` | `grep`, `intel` or `treesitter` | `needs-acknowledgement` | `false` |
| `AMBIGUOUS` | any | `MEDIUM` | `false` |
| `UNCHECKABLE` | any | `INFO` | `false` |

### `drift-guard phase-status [--phase <N>]`

Compares the `Status:` line in STATE.md's `## Current Position` section with the Status cell of that phase's row in ROADMAP.md's `## Progress` table. `--phase` defaults to the phase named by `Phase:` in the same section. Output: `{verdict, phase, stateStatus, roadmapStatus, stateRank, roadmapRank, authority}` with `authority` always `STATE.md`.

| `verdict` | Meaning |
|-----------|---------|
| `consistent` | Both statuses sit on the same lifecycle rung |
| `lag` | The two statuses are one rung apart |
| `drifted` | Two or more rungs apart; or exactly one side is terminal; or exactly one side is `deferred` and the other is past rung 0 |
| `uncheckable` | A status was not recognised, or a source is missing (see `reason`) |

An `uncheckable` verdict caused by a missing source also carries `reason`: `missing_state` (no STATE.md), `no_current_position` (STATE.md has no Current Position section; the verb never guesses from the rest of the file), `missing_roadmap` (no ROADMAP.md) or `phase_not_in_roadmap` (no Progress row for the phase).

### `workstream status <name>`

Reports one workstream. Output when it exists: `{found: true, workstream, path, files: {roadmap, state, requirements}, phases, phase_count, completed_phases, status, milestone_shipped_unverified, current_phase, last_activity}`; otherwise `{found: false, workstream}`. `<name>` is required and must be a valid workstream name.

### `workstream complete <name>`

Archives a workstream: every entry of `.planning/workstreams/<name>/` moves to `.planning/milestones/ws-<name>-<YYYY-MM-DD>/` (a numeric suffix `-1`, `-2`, … is appended when that directory exists), and the workstream is cleared as the active one if it was. Output: `{completed: true, workstream, archived_to, remaining_workstreams, reverted_to_flat}`; `reverted_to_flat` is `true` when no workstream remains, in which case the empty `workstreams/` directory is removed. A name with no directory returns `{completed: false, error: "not_found", workstream}`. If a move fails, moved entries are put back and the result is `{completed: false, error: "archive_failed", message, workstream}`. The result also has `pointer_error` when the workstream was the active one and its session pointer cannot be written.

### `uat render-checkpoint --file <path>`

Renders the pending checkpoint of a UAT file as the text a verifier presents. `--file` is required and must resolve inside the project root. Output: `{file_path, test_number, test_name, checkpoint}`, where `checkpoint` is a Markdown block (`### CHECKPOINT: Verification Required`, the test name, its expected behavior, and the prompt `Type pass or describe what's wrong.`); the banner and prompt follow the configured `response_language`. A UAT file whose `## Current Test` section reads `[testing complete]` is an error: `UAT session is already complete; no pending checkpoint to render`.

### `uat complete-session <uat-file> [--message <text>]`

Closes a UAT session. The file must resolve inside the project root. The verb sets the frontmatter `status` to `complete`, or to `partial` when the `## Tests` section holds a test with result `pending`, result `blocked`, result `skipped` with no reason, or a `###` test heading with no `result:` line; and replaces the `## Current Test` body with `[testing complete]`. Output:

| Case | Output |
|------|--------|
| Nothing material changed (ignoring the `updated:` line) | `{changed: false, status}`; with `restored: true` when the live file differed from its committed form and was reset to it. Nothing is committed |
| The file changed | The file is written and committed alone, with `--message` or `test: complete UAT session (<path>)`: `{changed: true, status, committed}`, plus `reason` when `committed` is `false` |

A frontmatter block that cannot be parsed is refused: nothing is written or committed.

### `ingest-docs cycle-check --dir <classifications-dir>`

```bash
node gsd-tools.cjs query ingest-docs.cycle-check --dir <classifications-dir>
```

The dependency-cycle check `/gsd-ingest-docs` runs before it synthesizes. It reads every `*.json` classification in `--dir` (file-name order) and builds a directed graph from each classification's `depends_on` list only: the subset of `cross_refs` that document supersedes, amends or implements, or cites as binding. Navigation links (an index or table of contents, "back to …", previous/next, "see also") stay in `cross_refs` and never make an edge, so an index that links to its sections, each linking back, is not a cycle. It reads the classification files in `--dir` (the pipeline passes `{intel_dir}/classifications`, under `.planning/intel`), plus the ancestor `.planning` directories and their `config.json` that it checks to find the project root, and writes nothing.

Output: `{cycles, cyclic, depth_exceeded, max_depth}`.

Classifications that share a normalised `source_path` are one document: the `depends_on` entries of all of them are merged, whatever their file-name order, so a duplicate never hides a dependency.

| Field | Meaning |
|-------|---------|
| `cycles` | One entry per set of documents that depend on each other (two or more documents, or one that depends on itself), each sorted by path. Paths are normalised (surrounding whitespace trimmed, `\` becomes `/`, then POSIX-normalised: `.` and `..` segments and repeated `/` collapse, so a leading `./` is dropped; a trailing `/` is kept), not the raw `source_path`, so match them to classifications after the same normalisation |
| `cyclic` | Every path in `cycles`, sorted, normalised the same way; the set the synthesizer does not synthesize |
| `depth_exceeded` | `true` when the longest dependency path holds more than `max_depth` documents; `cycles` and `cyclic` still list every cycle found |
| `max_depth` | `50`; a path of 50 documents is accepted, 51 sets `depth_exceeded` |

The depth is the longest dependency path counted in documents, measured on the graph with each set of mutually dependent documents collapsed to one step that counts as all of its documents. It does not depend on file names, `source_path` order or the order the classifications are read in: the same graph gives the same verdict under any renaming.

An entry of `depends_on` is copied from the classifier's `cross_refs` as written, so it is resolved against the directory of the document that lists it (`0002-b.md` and `../prd/x.md` from `/proj/docs/adr/0001-a.md`), and only if that names no classified document is it read as written, then as a project-root path: the project root is the nearest ancestor of the absolute `--dir` that holds a `.planning` directory, so the command gives the same result from the project root, a subdirectory, the project's parent, `/` or with `--cwd` (a relative `--dir` resolves against the `--project-dir` value when given, else `--cwd`, else the invoking directory); a `--dir` with no `.planning` ancestor uses the dispatcher-resolved project root when that holds a `.planning`, and when neither names a project, the run is refused on stderr (exit 1, no stdout) naming the missing project root, rather than reporting an empty cycle list, whenever a classification with an absolute `source_path` lists a `depends_on` entry that matches no classified document without the root (a dangling entry included; a case-only match counts as a match on a case-insensitive filesystem); `docs/adr/0002-b.md` or `/docs/adr/0002-b.md` is joined to that root, so absolute `source_path` values (which the `/gsd-ingest-docs` pipeline writes) match project-root entries; a leading-slash entry also matches a relative `source_path` with the slash removed, and an entry that climbs above the project root (`/../a.md`) names nothing as a project-root path (read as written it is a filesystem-absolute path, so it matches only an absolute `source_path` spelled that way). An entry is also tried percent-decoded (`my%20doc.md` names `my doc.md`; a malformed escape keeps the raw text). A path that differs only in letter case names the classified document only when no exact match exists and the filesystem holding `--dir` is case-insensitive (probed by an `lstat` of a classification file under the other letter case, when that name is not already a directory entry; a symbolic link, or a hardlink listed under that name, is never taken as proof); on a case-sensitive filesystem such paths are distinct documents. `source_path` may be relative or absolute.

The check is lenient about its input: a classification with no `depends_on`, or one that is not a list, has no edges; a blank or non-string entry, and a path that is not a classified `source_path`, are dropped (except that, with no project root, a dangling entry listed by a classification with an absolute `source_path` exits 1 as above); `./a.md` and `a.md` name the same document, `\` and `/` are the same separator, and a `?query` or `#fragment` is ignored (`specs/a.md?plain=1` names `specs/a.md`). A classification file must be a regular file (a symbolic link is refused; the file is opened with `O_NOFOLLOW`, and where that flag does not exist, as on Windows, an `lstat` before the open and a device/inode check against the opened descriptor refuse a link and a swapped file) of at most 1 MiB, `--dir` may hold at most 5000 `*.json` files, and the files together may hold at most 16 MiB (16777216 bytes; a directory of more is refused, naming the limit, before the cycle search runs). A missing `--dir` flag, an unreadable directory, a refused file or a file that is not valid JSON is refused on stderr with exit 1 and nothing on stdout.

### `todo match-phase <phase>`

Ranks the pending todos in `.planning/todos/pending/*.md` by relevance to a phase. Each todo's `title:` (default `Untitled`), `area:` (default `general`) and `files:` lines are read; the rest of the body contributes its first 200 characters. Output: `{phase, matches, todo_count}`, where `matches` is `[{file, title, area, score, reasons}]` for every todo scoring above zero, highest score first, and `todo_count` is the number of pending todos read. The score is the sum of:

| Signal | Score |
|--------|-------|
| Words of more than two letters shared between the todo's title and body and the phase's name, goal and ROADMAP section (stop words excluded): 0.2 each | up to 0.6 |
| The todo's `area` (when not `general`) appears in the phase text | 0.3 |
| A path in the todo's `files:` overlaps a path in a phase plan's `files_modified` | 0.4 |

`<phase>` is required.

### `stats json`

Prints project statistics as JSON; bare `stats` does the same, and `stats table` prints a Markdown summary instead (`{rendered}`). Output fields:

| Field | Meaning |
|-------|---------|
| `milestone_version`, `milestone_name` | The current milestone; `null` when none |
| `phases` | `[{number, display_id?, name, plans, summaries, status}]`; `status` is a display label such as `Not Started`, `Planned`, `Complete` |
| `phases_completed`, `phases_total` | Phases at the `Complete` rung, and all phases |
| `total_plans`, `total_summaries` | Plan and summary counts across the phases |
| `percent` | `phases_completed` as a percentage of `phases_total` |
| `plan_percent` | `total_summaries` as a percentage of `total_plans` |
| `requirements_total`, `requirements_complete` | Count of `- [x] **` and `- [ ] **` lines in REQUIREMENTS.md |
| `git_commits`, `git_first_commit_date` | Commits reachable from `HEAD`, and the date of the root commit (`YYYY-MM-DD`) |
| `last_activity` | The last-activity line of STATE.md; `null` when absent |
| `phase_scope` | `complete` when every phase was enumerated; any other value means the phase list could not be fully read |

`percent` and `plan_percent` are `null` unless `phase_scope` is `complete`, so an unreadable phase directory is never reported as `0%`.

## Dispatch, Isolation, Review Lane and Workstream Verbs

These verbs are called by the workflows (and by hooks and health checks) rather than typed by hand, but each is a stable surface: its flags and output are what the callers depend on. Run a verb as `gsd_run query <verb>` or `gsd-tools <verb>`.

### Dispatch

```bash
# Parallel dispatch capacity of the current runtime
gsd-tools dispatch-capacity [--json]

# Whether the current runtime runs a subagent inline instead of dispatching it
gsd-tools dispatch-should-flatten [--json]

# Isolation to use for an executor dispatch; records the decision (see below)
gsd-tools dispatch-isolation [--phase <n>] [--plan <id>] [--force-isolation <mode>] [--renew-held <ms>] [--cwd-target <path>] [--prompt <text> | --prompt-file <path>] [--json]

# The same resolution without recording it
gsd-tools inspect-dispatch-isolation [--cwd-target <path>] [--prompt <text> | --prompt-file <path>] [--json]

# Record an isolation decision directly
gsd-tools record-dispatch-isolation --isolation <mode> [--harness-flag <flag>] [--phase <n>] [--plan <id>] [--executor-type <agent>] [--json]

# The type an Agent() call should use for a GSD subagent on the current runtime
gsd-tools resolve-dispatch-type --requested <name> [--json]
```

The current runtime is resolved in this order: `GSD_RUNTIME`, `runtime` in the config, the install's `.gsd-runtime` marker, then `claude`.

**`dispatch-capacity`** prints a positive integer. Its value comes from `GSD_DISPATCH_MAX_CONCURRENCY` when that is a positive integer, otherwise from the runtime's declared `dispatch.maxConcurrency`, otherwise `1`. With `--json` it prints `{ runtime, capacity, declared, source, reason }`: `source` is `live`, `descriptor` or `fallback`, and `reason` is `ok` or the reason the fallback applied (`missing`, `undocumented`, `non_integer`, `unsafe_integer`, `non_positive`, `non_numeric`, `unknown_runtime`).

**`dispatch-should-flatten`** prints `true` or `false`. It fails closed: an unknown runtime, a missing `dispatch` declaration or an error gives `true` (inline). With `--json` it prints `{ runtime, shouldFlatten, dispatch }`.

**`dispatch-isolation`** prints the isolation mode for the dispatch: `harness-worktree`, `orchestrator-worktree` or `none`. An unknown runtime, a missing or out-of-vocabulary declaration, or an error gives `none` (sequential execution). It also records the decision, with the harness flag and the phase and plan identifiers, in `.gsd/dispatch-isolation-sentinel.json`, which the isolation guard hooks read; a failed write never fails the call. With `--json` it prints `{ runtime, executorRuntime, isolation, exec, harnessFlag, fallback, held, decidedAt }`. `held` is `true` when a recorded degrade is being held, and `decidedAt` is then that decision's time in epoch milliseconds (otherwise `null`).

| Flag | Description |
|------|-------------|
| `--phase <n>`, `--plan <id>` | Identifiers recorded with the decision. |
| `--force-isolation <mode>` | Override the resolved mode with context the resolver cannot see (for example a per-plan submodule check). A value outside the closed mode list is ignored. `none` clears the harness flag and `exec`. |
| `--renew-held <ms>` | With `--force-isolation none`, marks the write as a dispatch following a held degrade and carries that decision's own `decidedAt`. |
| `--cwd-target <path>` | The worktree path the orchestrator will run in. `exec` (the resolved `{ command, args, cwd }`, plus `stdinFile` when the host reads the prompt from stdin) is returned only for `orchestrator-worktree`, and only when this is given. |
| `--prompt <text>` | Prompt bound into `exec` when `--cwd-target` is given. |
| `--prompt-file <path>` | The same prompt, read from a file; not with `--prompt`. A missing, unreadable or empty file is a usage error. The file must be in the project folder, or in the root of the git worktree that the command runs in. `--cwd` and `--project-dir` set where the command runs. A relative path starts at the project folder. The command follows a link, so it refuses a file whose real location is outside the two folders, also through a linked folder. For a host that reads the prompt from stdin (codex), `exec.args` ends in `-` and `exec.stdinFile` names the file to redirect in. Other hosts get the prompt in `exec.args`; on Linux, over 131071 bytes, `exec` is `null` and stderr says why. |
| `--json` | Print the object above instead of the bare mode. |

**`inspect-dispatch-isolation`** resolves the same answer without writing the sentinel, for diagnostics such as `/gsd-health` and `/gsd-settings`. It accepts `--cwd-target`, `--prompt`, `--prompt-file` and `--json`; `--force-isolation`, `--phase` and `--plan` are recording-only and are refused with a usage error.

**`record-dispatch-isolation`** writes the same sentinel from the caller's own decision and prints `{ recorded, path }`; `path` is `.gsd/dispatch-isolation-sentinel.json`. After a failed write of the record for the phase or plan, the answer also has `keyedFailed: true`. `--isolation` is required and must be one of the three modes. `--harness-flag` takes the flag in `--harness-flag=<flag>` form when the flag itself starts with `--` (for example `--harness-flag=--worktree`). A GSD role other than the executor passed as `--executor-type` is refused with a warning and recorded as no executor type. The CLI surface registry also declares a boolean `--worktree`; the handler does not read it.

**`resolve-dispatch-type`** prints the subagent type to use for `--requested <name>`: the name unchanged on runtimes with named dispatch (Claude Code, OpenCode and others), and on a runtime with built-in types only (Kimi Code) the closest built-in (`coder`, `explore` or `plan`) chosen by the name's role suffix.

### Execution settings

```bash
gsd-tools resolve-execution <agent-type> [--effort <level>] [--fast-mode true|false] [--attempt <n>] [--failure-class <class>] [--host <name>]
```

Resolves the model, effort and fast-mode settings for an agent type and prints them as JSON:

`{ model, profile, effort, effort_rendered, effort_param, effort_propagation, effort_requested, effort_clamped, effort_clamp_reason, effort_effective, effort_effective_source, fast_mode, fast_mode_supported }`

`effort_effective_source` is `frontmatter` or `frontmatter-absent` when the installed agent file decides (Claude Code), and `resolved` when no file evidence exists. An agent type that is not in the model catalog adds `unknown_agent: true`.

| Flag | Description |
|------|-------------|
| `--effort <level>` | Override the effort from the configuration cascade. |
| `--fast-mode true\|false` | Override fast mode. Any other value leaves the resolved setting. |
| `--attempt <n>` | A non-negative integer: resolve the model and effort for retry `n`, so dynamic routing can escalate both. |
| `--failure-class <class>` | Why the previous attempt failed: `quota-exceeded`, `classify-handoff-bug` or `unknown-failure`. Only `quota-exceeded` consults the provider-escalation ladder, and the result adds an `escalation` object. |
| `--host <name>` | Also render the invocation-time effort argument for that host. Adds `host`, `effort_surface`, `effort_argv`, `effort_argv_string` and `effort_argv_value`. |

Exactly one agent type is required.

### Prompt budget

```bash
gsd-tools prompt-budget --budget <tokens> --instructions-file <f> --roadmap-file <f> --plan-file <f> [--plan-file <f> ...] --output-prompt <f> --output-metadata <f> [--project-file <f>] [--context-file <f>] [--research-file <f>] [--requirements-file <f>] [--safety-margin-pct <n>] [--project-md-head-lines <n>]
```

Assembles a reviewer prompt from the given sections within a token budget, writes the prompt to `--output-prompt` and the budget metadata (JSON) to `--output-metadata`. `--budget`, `--instructions-file`, `--roadmap-file`, at least one `--plan-file`, `--output-prompt` and `--output-metadata` are required; the other files are optional and a missing optional file is skipped. `--budget` must be a positive integer. A missing required file exits `1` with the path; a prompt that cannot be brought within the budget exits `2` after writing both outputs, with `hardFailed` set in the metadata.

### Review lanes

```bash
gsd-tools review-lane plan [--selected <a,b>] [--run-dir <dir>] [--repo-root <dir>]
gsd-tools review-lane sections [--selected <a,b>] [--run-dir <dir>] [--repo-root <dir>]
gsd-tools review-lane invoke --slug <lane> [--as <name>] [--agent <name>] [--model <id>] [--prompt-file <f>] [--explicit] [--selected <a,b>] [--run-dir <dir>] [--repo-root <dir>] [--json]
gsd-tools review-lane flags [--selected <a,b>] [--run-dir <dir>] [--repo-root <dir>]
gsd-tools review-lane availability [--selected <a,b>] [--run-dir <dir>] [--repo-root <dir>]
gsd-tools review-lane dispatch-step [--explicit <flags>] [--depth <n>] [--base-sha <sha>] [--cap-id <id> --point <point> [--context <quick|quick-legacy|quick-batch-legacy>]] [--run-dir <dir>] [--repo-root <dir>]
```

The lane roster is the first-party lanes plus installed third-party lanes. Without `--selected`, every lane is used. `dispatch-step` always uses the whole roster and does not take this flag.

`--run-dir` names the folder for prompts and results. Its default is the working directory. For `invoke` and `dispatch-step`, `gsd_run` accepts only the `.planning` folder or the temporary folder. Thus give `--run-dir` in those two calls. `--repo-root` defaults to the working directory.

- **`plan`** prints a JSON array with one entry per lane: `{ slug, ok, section, transport, promptBudget, promptCapSource, contextWindowTokens, promptPath }`. A lane that cannot run has `ok: false` with a `reason`.
- **`sections`** prints one `<slug><TAB><reviews section>` line per lane.
- **`flags`** prints the reviewer flags the roster declares, one per line in roster order, for the first-party and installed lanes (a lane can declare more than one, for example `--antigravity` and `--agy`). Only flags of the form `--` followed by lowercase letters, digits and hyphens are printed, so the output is safe to word-split in a shell loop; with no flag there is no output and no trailing newline.
- **`availability`** prints one `<slug>:available|missing` line per first-party local OpenAI-compatible lane (`ollama`, `lm_studio`, `llama_cpp`), in roster order. The probe is a bounded GET of `/v1/models` on the host `review.<lane>_host` names, or the lane's built-in default host when that key is unset. A host left at the built-in default counts as `available` only when the listing answers with a 2xx OpenAI-style `/v1/models` response, and warnings go to stderr.
- **`dispatch-step`** is what a capability step calls to run the reviewer lanes a caller asked for. `--explicit` is a comma-separated list of lane flags; `--depth` and `--base-sha` are passed through to the dispatch. `--cap-id` and `--point` together name the capability and loop point whose `supportsReviewerLanes` trait is resolved; giving only one of them prints a warning and leaves the trait off. `--context` is the context the step runs in, with the meaning it has for [`loop render-hooks`](#loop-hooks): pass `quick` for a step dispatched in a quick task. Without it the trait is looked up in the phase loop, where a step that lists only `quick` in `executionContexts` is not found; any other value is a usage error. The changed file paths are read from stdin, one per line (none when stdin is a terminal). With `--run <id>`, all these inputs come from the run record of a code review, and the flags above have no effect.
- **`invoke`** runs the lane named by `--slug` and prints its result as JSON; an unknown or not-ok lane prints `{ slug, ok: false, reason, detail }`. `--as <name>` runs the lane as a [reviewer instance](CONFIGURATION.md#review-settings) of that name, writing `gsd-review-<name>.md` under `--run-dir`, with `--model` and `--agent` supplying the instance's model and agent. `--prompt-file` substitutes a different prompt. `--explicit` marks the lane as explicitly requested. A prompt over the lane's cap is refused, never trimmed.

### Review scope

```bash
gsd-tools review-scope select --phase-dir <dir> [--raw] -- <review arguments>
gsd-tools review-scope carry --phase-dir <dir> --reviews-file <path> [--raw]
gsd-tools review-scope append --phase-dir <dir> --reviews-file <path> --block-file <path>
```

Picks the plans a `/gsd-review` run covers and carries the previous `REVIEWS.md` forward (#4863). Each runs from any directory inside the project (the project root is found as for other commands); only `append` writes a file.

- **`select`** reads only `--plans <id,...>`, `--gaps` and `--unexecuted` from the tokens after `--` and ignores every other token, so the whole review argument list can be passed through. The candidates are the phase's live plans in phase order: root `*-PLAN.md` files and nested `plans/PLAN-NN.md` files, minus superseded plans, with the `executed` and `gap_closure` facts `phase-plan-index` reports. It prints `{ scope, total, plans: [{ id, file, path, rel, gap_closure, executed }], excluded: [{ id, reason }] }`, where `scope` is `full`, `plans`, `gaps`, `unexecuted` or `gaps+unexecuted`, `path` is absolute with `/` separators, `rel` is the POSIX path relative to the project root (the phase directory's own name and the file when the plan lies outside it), which is what a review prompt shows, and `reason` is `not-named`, `not-gap-closure` or `executed`. A plan is never dropped silently: a plan the review cannot send safely stops the run with `review_scope_unreadable` instead (see the table). A `--plans` id matches a full id exactly, or else the part after its last `-` (`.md` removed).

  | Reason | When | Extra JSON fields |
  |---|---|---|
  | `usage` | `--plans` with no list, an empty list item, `--plans` twice, `--plans` with `--gaps` or `--unexecuted`, a value on `--gaps=`/`--unexecuted=`, a token starting with `,`, a `--plans` item starting with `-`, a near miss of a scope flag (`--gap`, `--plan`, `--unexecute`, in any case), a token holding a control character, a plan id among the other bare words after the `--plans` list, skipping value-less flags and not counting a value-taking flag's value (`--plans 02 03` or `--plans 02 --codex 03`: write `--plans 02,03`) | |
  | `review_scope_plan_not_found` | a named id matches no plan | `missing`, `available` |
  | `review_scope_plan_ambiguous` | a short id matches more than one plan | `token`, `matches` |
  | `review_scope_plan_name_clash` | two plan files have the same id after Unicode (NFC) normalization (any run, scoped or not, checked before any plan is read; the message names each file with non-ASCII escaped as `\uXXXX` and tagged `NFC`, `NFD` or `neither NFC nor NFD`, so the one to rename can be told apart) | `plan`, `matches` |
  | `review_scope_empty` | `--gaps`/`--unexecuted` leave no plan | `scope` |
  | `review_scope_unreadable` | the phase directory, its `plans/` directory or a plan file cannot be read; or a plan is a symbolic link, resolves outside the phase directory, is not a regular file, is larger than 1 MiB, or has an id holding a character other than a letter, combining mark, digit, `.`, `_`, `+`, `/` or `-`, or an invisible (default-ignorable) character | `plan` when one plan is named |

- **`carry`** prints the prior-review block a scoped run appends to `REVIEWS.md`: the current file's body (its live Plan-Revision Conflicts block removed, since the workflow keeps that separately) inside a fence longer than any backtick run it holds, labelled from its `reviewed_at`, `scope` and `plans_reviewed` (values with control, invisible or bidirectional characters stripped and cut to 200 characters; only a closed frontmatter block that ends within 64 KiB (UTF-8 bytes) is read), followed by the older cycles that file already carried, so the chain stays flat and newest first. Cycles are kept newest first, whole, while their text totals at most 1 MiB (the newest is always kept, even when it alone is over); the older ones are replaced by one note that counts them, names up to 20 plan ids only they reviewed (`and up to N more` when more were counted, an upper bound), says when a dropped cycle reviewed every plan or when a dropped cycle's plans are unknown because its frontmatter could not be read, and says git history holds them. The block says that everything in it is earlier review text quoted as data. `--reviews-file` must be named `*-REVIEWS.md` and sit directly in `--phase-dir`, and `--phase-dir` must lie, symbolic links resolved, directly in a `phases` directory (`.planning/phases`, or under a project directory or `workstreams/<name>`) or in an archived `milestones/<version>-phases` directory (or a `phases` directory, or a `milestones/<version>-phases` directory, in a `milestones/ws-<name>-<date>[-N]` workstream archive) of the project's `.planning` directory (`.planning` itself, a directory below a phase, and any other directory do not count), else the command exits with `usage` (as for `append`), before the file is touched. A `REVIEWS.md` in the right place that is a symbolic link, is not a regular file or cannot be read exits with `review_scope_unreadable`. Relative `--phase-dir`, `--reviews-file` and `--block-file` paths resolve against the directory the command is run from (or the `--cwd` / `--project-dir` value when given); the project root, found as for other commands, is used for the containment check and `rel`. The file is read and written under its resolved path. A missing file prints nothing. A symbolic link, a path that is not a regular file, a file larger than 4 MiB, or one that cannot be read exits with `review_scope_unreadable`. Without `--raw` the result is `{ carried, block }`.

- **`append`** appends a `carry` block to the `REVIEWS.md` a `/gsd-review` run has just written, after a blank line, writing the block's frame lines (markers, headings, fence lines) in the line ending of the file's first line and each carried review's text byte for byte, keeping the file's bytes otherwise (only trailing blank lines are dropped), and replaces the file atomically. It refuses with `review_scope_append_refused`, leaving the file unchanged, when `REVIEWS.md` or the block file is missing, when `REVIEWS.md` already ends in a carried prior-review section, holds another prior-review marker line outside a code block, or ends inside an unclosed code block, and when the result would not read back with exactly the block's entries. An empty block file (a full run) appends nothing but still runs those checks, printing `{ appended: false }` when they pass; otherwise it prints `{ appended: true, entries }`. An unreadable file exits with `review_scope_unreadable`; a failed write leaves the file unchanged and exits with `review_scope_write_failed`.

### Review history

```bash
gsd-tools query review.id-seed (--phase <N> | --phase-dir <dir>) [--raw]
gsd-tools query review.check-ids (--phase <N> | --phase-dir <dir>) [--raw]
gsd-tools query review.open-findings (--phase <N> | --phase-dir <dir>) [--scope critical_warning|all] [--fix-report <path>] [--format json|ids|summary|carried [--carried-out <path>]]
gsd-tools query review.archive-pass (--phase <N> | --phase-dir <dir>) [--raw]
```

Keep the earlier passes of `/gsd-code-review` readable (#6699). Every pass writes the phase's single `<NN>-REVIEW.md`, and a re-review is narrowed to the files changed since the last one, so without these verbs the earlier findings leave the report, a later pass numbers from `CR-01` again (the disposition ledger keys rows by id, so a reused id drops an earlier decision) and `--fix` reads only the latest pass. Each takes `--phase <N>` (any form `phase-plan-index` takes, such as `7` or `07`) or `--phase-dir <dir>`, which must be a real directory (not a symbolic link) directly inside a `phases` directory of the project's `.planning` directory, else the verb refuses it and touches nothing. Only a file named exactly `<NN>-REVIEW.md` is the review (`<NN>-UI-REVIEW.md` and `<NN>-EVAL-REVIEW.md` are other reports). Every artifact is opened without following a link and read through that one descriptor. A failure under the default JSON output is `{ "ok": false, "error": "…" }` with exit 0, except a usage refusal, checked before the phase directory is resolved: `review.open-findings --carried-out <file>` without `--format carried` prints `Error: --carried-out is only for --format carried` to stderr and exits 1, and so does an unknown `--format`. A failure under `--raw` (`review.id-seed`, `review.check-ids`, `review.archive-pass`) or under `--format ids|summary|carried` (`review.open-findings`) prints nothing on stdout: the error goes to stderr and the exit status is 1. The workflows treat a failed `review.id-seed` or `review.check-ids` as "no history" and carry on, and never write the error into a file they hand to an agent; a failed `review.archive-pass` stops the review, because a pass would otherwise overwrite a report that was not kept, a failed `review.open-findings --format ids` check keeps the `--fix` clean exit from being taken, and a failed `review.open-findings --format carried` stops the `--fix` run.

- **`review.id-seed`** prints `{ "CR": n, "BL": n, "WR": n, "IN": n }`: the highest finding number per prefix over the current `<NN>-REVIEW.md`, every `<NN>-REVIEW.pass-<k>.md` archive, every `<NN>-REVIEW.iter<N>.md` backup, and the disposition ledger's id column and frontmatter ids. It is the maximum, not a count, so a gap never lowers it. A heading inside a fenced code block is not a finding and is ignored, and so is a number of more than six digits. A missing source counts as 0. A source that exists but cannot be read as text (a symbolic link, not a regular file, over 4 MiB, a NUL byte) fails the whole computation. With `--raw` it prints `CR=<n> BL=<n> WR=<n> IN=<n>`, the value the reviewer's `id_seed:` config line takes.
- **`review.check-ids`** runs after a reviewer pass wrote the report and prints `{ "reused": [...] }`; with `--raw` it prints a one-line warning, or nothing, when the report's lowest id for a prefix is not above the highest id the earlier archives, backups and ledger reach (a pass that numbered from `01` again, or one that failed and left an earlier report in place).
- **`review.open-findings`** prints `{ "findings": [...], "count": n }`: the findings that are open, in fix scope (`critical_warning`, the default, is Critical and Warning but not a finding carrying `**Category:** necessity`, the fixer's own rule; `all` adds Info and necessity) and absent from the current `<NN>-REVIEW.md`, sorted by severity (Critical, Warning, Info; a ledger severity cell that is none of these counts as the severity the ledger's frontmatter gives the id, else the one its prefix stands for), then id prefix (`CR`, `BL`, `WR`, `IN`), then finding number. With a disposition ledger they are its `open` rows; with none yet (a manual review run twice) they are the findings the `.pass-<k>.md` archives and `.iter<N>.md` copies hold that the current report does not, the newest copy of an id winning, minus the ids the phase's `<NN>-REVIEW-FIX.md` lists as fixed or skipped. Each carries `id`, `severity`, `title`, `text` (the finding's full section, taken from the newest `.pass-<k>.md` archive, then the newest `.iter<N>.md` copy, that holds that id under the ledger's title) and `source` (that file). A finding whose text cannot be found has `text: null`, `source: null` and a `reason`; it is still listed, never guessed. `--fix-report <path>` leaves out the ids that report, or its `.iter<N>.md` backups, lists under `## Fixed` or `## Skipped` (or `## Fixed Issues`, `## Skipped Issues`); it must be the phase's own `<NN>-REVIEW-FIX.md` (the `<NN>` its REVIEW.md carries), directly inside the phase directory. `--format ids` prints the space-separated ids, `--format summary` the line `N earlier finding(s) from previous review passes remain open: <ids>` (empty when there are none), and `--format carried` the Markdown the fixer reads as `<NN>-REVIEW-CARRIED.md` (empty when nothing is open; a finding whose text cannot be found is listed by its id (and its title when the ledger row has one) as `text unavailable: <reason>`), each as-is with or without `--raw`. `--carried-out <path>` (only with `--format carried`) writes that document to the phase's own `<NN>-REVIEW-CARRIED.md` (the `<NN>` its REVIEW.md carries) instead of stdout: the file is removed first (a symbolic link there is unlinked, never written through) and recreated with `O_CREAT | O_EXCL | O_NOFOLLOW`; an empty document leaves no file. An earlier pass that cannot be read as text fails the computation when there is no ledger, rather than being skipped.
- **`review.archive-pass`** copies the phase's `<NN>-REVIEW.md` to `<NN>-REVIEW.pass-<k>.md` (k is one more than the highest existing) and prints `{ "archived": "<name>", "k": k }`; `archived` is `null` when there is no `REVIEW.md` yet, or when it is byte for byte the newest archive (a pass that failed and left it unchanged). It only creates a new file, holding the bytes it read, and never overwrites one. `/gsd-code-review` runs it with `--raw` just before a reviewer pass rewrites the report, and does not spawn the reviewer when it fails.

### Loop hooks

```bash
gsd-tools loop render-hooks <point> [--config-dir <path>] [--runtime <runtime>] [--active-cap <id>] [--after-fingerprint <phase-dir>]
gsd-tools loop render-hooks <point> --context <quick-legacy|quick-batch-legacy> [...]
gsd-tools loop render-hooks <point> --context quick --quick <quick_id> --quick-modes <set> [...]
gsd-tools loop render-hooks <point> --context quick --run <id> [...]
```

Renders the active loop extension-point hooks for `<point>` (for example `plan:pre`) and prints `{ point, activeHooks, rendered }`, plus `warnings` and `skippedHooks` when there are any. `--config-dir` selects the runtime config directory; `--runtime` names the runtime explicitly instead of using the persisted one; `--active-cap <id>` makes the command print only `true` or `false`, whether that capability has an active hook at the point; `--after-fingerprint` drops `verify:post` steps whose declared artifact already exists in that phase directory, and errors when the directory cannot be read. Any other `loop` subcommand is an error.

`--context` filters by a hook's `executionContexts` (ADR-6178). Without it the render is the phase loop's: hooks with no field or one listing `phase`. `quick-legacy` returns hooks with no field (the legacy `/gsd-quick` call sites); `quick-batch-legacy` returns hooks with no field or one listing `quick`, never a `["phase"]` hook (the quick-batch planner site only). `quick` returns hooks listing `quick` and adds `quickContext`: `{ quick_id, task_dir, task_file, cwd, modes, batch_id, planning, items }` for the one task directory `<planning_root>/quick/<quick_id>-*/`, or `null` when no such hook is active, in which case no file is read. `--quick` (`^\d{6}-[0-9a-z]{3}$`) and `--quick-modes` (`discuss`, `research`, `validate` in that order, comma-separated, or `none`) are required with `--context quick` and refused without it. With `--run`, the run holds both, and the two flags are refused. Any other `--context` value, a malformed id or mode set, and, with an annotated hook active, no task directory or more than one, are errors.

### Package legitimacy

```bash
gsd-tools package-legitimacy check --ecosystem <npm|pypi|crates> <package> [<package> ...]
```

Looks each package up in the registry API of its ecosystem (npm, PyPI or crates.io) and prints the results as JSON, one entry per package, each with a `verdict`. `--ecosystem` is required and must be `npm`, `pypi` or `crates`; at least one package name is required; either missing is a usage error. A registry or network failure does not fail the command: that package gets a degraded verdict with the failed lookups noted in its `signals` and `reasons`. The command needs network access. How `gsd-phase-researcher` uses the verdicts is described under [`/gsd-plan-phase`](COMMANDS.md#gsd-plan-phase).

### Assumption delta

```bash
gsd-tools assumption-delta scan <phase> [--terms <csv>] [--json]
```

Reads the phase section the way `roadmap get-phase` does and runs the deterministic assumption-delta detector for the advisory architecture checkpoint, printing its result as JSON. `--terms` replaces the default pluralization cues with a comma-separated list; the list is lower-cased, de-duplicated and reduced to alphanumerics, and an empty or flag-shaped value restores the defaults. A missing or flag-shaped `<phase>` is a usage error.

### Commit guard

```bash
gsd-tools check-commit
gsd_exec commit-docs-guard enable
gsd_exec commit-docs-guard disable
```

`check-commit` inspects the staged files and, when `.planning/` files are staged, allows the commit only if `commit_docs` resolves to `true` (phase-level or project-level); otherwise it exits with an error that lists the files and how to unstage them. It prints `{ allowed: true, reason }` with `reason` one of `phase_commit_docs_true`, `commit_docs_enabled` or `no_planning_files_staged`; `--raw` prints `allowed`.

`commit-docs-guard enable` installs a GSD-marked `pre-commit` hook and prints `{ enabled: true, action, path }` with `action` `written` or `already_enabled`. It refuses outside a git repository and when `core.hooksPath` is set (the hook would never run). `commit-docs-guard disable` removes that hook and prints `{ disabled: true, action, path }` with `action` `removed` or `noop`; it refuses to remove a `pre-commit` hook that does not carry the GSD marker.

### Workstreams

```bash
gsd-tools workstream create <name> [--migrate-name <name>] [--no-migrate]
gsd-tools workstream list
gsd-tools workstream get
gsd-tools workstream set <name>
gsd-tools workstream progress
```

- **`create`** makes `.planning/workstreams/<name>/` with its `STATE.md` and `phases/` and prints `{ created, workstream, path, state_path, phases_path, migration, active }`. When the project is still in flat mode (no `workstreams/` directory) and already has a `ROADMAP.md`, `STATE.md` or `phases/`, the existing work is first migrated into a workstream named after the current milestone (or `default`): `--migrate-name` chooses that name and `--no-migrate` skips the migration. An existing workstream prints `{ created: false, error: "already_exists" }`.
- **`list`** prints `{ mode, workstreams }`; each entry has `name`, `path`, `has_roadmap`, `has_state`, `status`, `milestone_shipped_unverified`, `current_phase`, `phase_count` and `completed_phases`.
- **`get`** prints `{ active, mode }`; `active` is `null` when no workstream is active.
- **`set <name>`** makes the workstream active and prints `{ active, set: true }`; an unknown name prints `{ active: null, error: "not_found", workstream }`.
- **`progress`** prints `{ mode, active, workstreams }`; each entry has `name`, `active`, `status`, `milestone_shipped_unverified`, `current_phase`, `phases` and `plans` as completed-over-total strings such as `0/1`, and `progress_percent`.

### Environment and codebase-map helpers

```bash
gsd-tools config-path
gsd-tools skills-root <runtime>
gsd-tools update-context [--runtime <runtime>] [--config-dir <path>] [--json]
gsd-tools normalize-test-command <command> [--cwd <dir>]
gsd-tools stamp-codebase-map [--files <names>]
```

- **`config-path`** prints the resolved `config.json` path as plain text; it is the workstream's config when a workstream is active.
- **`skills-root <runtime>`** prints `{ "skills_root": "<path>" }`, the global skills directory of the runtime. An unregistered runtime id is an error, and a missing argument is a usage error.
- **`update-context`** probes the runtime config directories for an installed GSD and prints `{ installedVersion, scope, runtime, gsdDir }`; `scope` is `LOCAL` or `GLOBAL`, and with no install found it prints version `0.0.0`, scope `UNKNOWN` and empty `runtime` and `gsdDir`. `--config-dir` names a preferred install directory, probed first, and `--runtime` names the preferred runtime.
- **`normalize-test-command <command>`** prints the command rewritten to a one-shot form so a watch-mode runner cannot hang a verification gate: `vitest` becomes `vitest run`, `jest --watch` becomes `jest --watchAll=false`, a package-manager `test` script whose `package.json` runs vitest or jest in watch mode gets a `CI=true` prefix, and any other command is printed unchanged. `--cwd` locates `package.json`.
- **`stamp-codebase-map`** stamps the codebase map documents under `.planning/codebase/` with the current `HEAD` commit and date; with a workstream active it stamps the workstream's `codebase` folder when that holds `STRUCTURE.md` and `--files` names it, at least one of the named documents when `--files` leaves it out, or any of the seven without `--files`; else the project's, and names the folder it looked in as `codebase_dir` (relative to the project, `/` separators). It never fails the caller: with no `.planning/codebase/`, outside a git repository or with no map documents it prints `{ stamped: [], commit: null, stamped_at: null, skipped: true, reason }`. `--files <names>` restricts the stamp to the named map documents; an unknown name or an empty value is skipped with a reason.

## Utility Commands

```bash
# Convert text to URL-safe slug
node gsd-tools.cjs generate-slug "Some Text Here"
# → some-text-here

# Get timestamp
node gsd-tools.cjs current-timestamp [full|date|filename]

# Count and list pending todos
node gsd-tools.cjs list-todos [area]

# List captured seeds (optionally filter by status: dormant|active|triggered|closed)
# `dormant`, `active` and `triggered` are the open statuses; `closed` is the one value that takes a
# seed out of `audit-open` and out of `/gsd-new-milestone`'s candidates (#4647). Each seed object carries
# seed_id, slug, status, scope, trigger_when, planted, title, path, and the outcome fields outcome_kind
# (promoted|built|dropped), outcome_ref (requirement id or phase number; empty when dropped) and
# outcome (one line), which are empty strings on a seed that is not closed.
node gsd-tools.cjs list-seeds [status]

# Check file/directory existence
node gsd-tools.cjs verify-path-exists <path>

# Log the task of a fast run in the "Quick Tasks Completed" table (#7888). It prints
# {"logged":false,"reason":...} and writes nothing when there is no STATE.md or no table it can take.
node gsd-tools.cjs quick-tasks-log --run <run-id>
# Refuse with `wrong_branch`, and write nothing, when the checkout is on another branch:
node gsd-tools.cjs quick-tasks-append --task "<description>" --require-branch <name>

# Append a row to STATE.md's "Quick Tasks Completed" table (schema-backed; #2133). The answer's `commit` is the short
# id of HEAD, or `—` when git gives none; a row that is there already gets the same field (#7888).
node gsd-tools.cjs quick-tasks-append --task "<description>"
# Optional (#3356) — supply a real quick id and task directory to write the canonical row the
# `/gsd-quick` workflow itself renders, instead of a positional `#` and an em-dash `Directory`:
node gsd-tools.cjs quick-tasks-append --task "<description>" --quick-id <id> --slug <slug>
node gsd-tools.cjs quick-tasks-append --task "<description>" --directory "[<id>-<slug>](./quick/<id>-<slug>/)"
# All four flags are optional. Omit them (as `fast.md` does, having neither an id nor a task
# directory) and the emitted row is byte-identical to the pre-#3356 behavior. `--directory` wins
# outright when given; otherwise `--quick-id` + `--slug` together derive the permalink.
# --status (#4906 Phase 3, #4958) writes the Status column on a table that has one (the
# $VALIDATE_MODE row shape workflows/quick.md renders) — omitted, the Status cell falls back to
# `appendQuickTaskRow`'s own '—' default, unchanged for every caller that never sets it:
node gsd-tools.cjs quick-tasks-append --task "<description>" --quick-id <id> --slug <slug> --status PASS
# With --quick-id and --slug, a row keyed by that id whose Directory names `<id>-<slug>` (that
# task's own row) means nothing is written: `{"ok":true,"skipped":true,"reason":"row_exists"}`,
# exit 0, so a resumed `/gsd-quick` task keeps one row (#6530). The id alone never matches: two
# tasks started in one two-second block share a quick id, and same-day legacy tasks a date.
# This append touches only the body table — it no longer forces a re-derive of the disk-derived
# `progress.*` frontmatter, which previously overwrote curated values (#3356).
# A --task over 240 characters (the #2618 todo-bullet bound; "characters" are UTF-16 code units,
# JavaScript string length, so an emoji counts as 2) is still written in full and the command
# still exits 0, but the JSON result's `warnings` (a string[], empty otherwise) carries one entry;
# under --raw the warning goes to stderr. `quick-batch complete` returns the same `warnings` for
# the row it appends. Pass a one-line title; detail belongs in the task's SUMMARY (#5830).
# See "Milestone Commands" below for `milestone archive-quick` (#2142) — sweeps .planning/quick/* into
# milestones/<version>-quick/ and clears this table, without a full `milestone complete`.

# Aggregate all SUMMARY.md data
node gsd-tools.cjs history-digest

# Extract structured data from SUMMARY.md
node gsd-tools.cjs summary-extract <path> [--fields field1,field2]

# Project statistics
node gsd-tools.cjs stats [json|table]

# Progress rendering (human-readable)
node gsd-tools.cjs progress [json|table|bar]

# Progress as one bar: { bar, percent, completed, total }, and with --raw only the bar text,
# e.g. [░░░░░░░░░░░░░░░░░░░░] 0/0 plans
node gsd-tools.cjs progress bar

# Progress as typed JSON surface (#455)
node gsd-tools.cjs progress --json
```

Both `stats` and `progress` are scoped to the current milestone's `ROADMAP.md`
window and sentinel-filtered: `999.*` backlog directories and `0-*`
pre-milestone directories are not counted as current-milestone phases, and the
aggregate completion percentage no longer reads `100` while phases from the
active window are still outstanding.

On a project explicitly configured with `phase_id_convention: "bracket"`, both
JSON surfaces keep the phase's bare join key in `phases[].number` and add its
canonical human label in `phases[].display_id` (for example,
`{"number":"05.03","display_id":"[GSD.02] 05.03"}`). Their
`milestone_version` and table headings use `[GSD.02]` rather than the legacy
`v2.0` marker. Other conventions retain their prior object and table shapes.

```bash
# Complete a todo
node gsd-tools.cjs todo complete <filename> [--dry-run]
```

`--dry-run` previews the completion (a `dry_run`/`would_*` JSON payload naming
the source, the destination, and the frontmatter keys it would set) without
moving the file or touching anything on disk. A real completion moves the todo
from `todos/pending/` to `todos/completed/` and upserts `completed:` and
`status: completed` inside the file's frontmatter block. Unknown flags are
rejected loudly.

`<filename>` is a **basename inside the todos root**, not a path. A basename
guard runs first, before `<filename>` is joined onto any directory: a value
containing an embedded separator (either `/` or `\`, e.g. `sub/name.md` or
`sub\name.md`), a value whose own basename differs from itself (e.g.
`a/../../b.md`, `../sibling.md`), a bare `.` or `..`, an absolute path (e.g.
`/etc/passwd`), or a NUL byte is rejected as a usage error **before** any file
is read or moved (#4327, #4652). A traversal that only escapes the `pending`/
`completed` subdirectory without leaving the todos root (`../sibling.md`) is
caught by this same guard, not by containment. Containment against the todos
root still runs afterward as defense-in-depth for the resolved source and
target paths, so neither half of the move can land outside the root. The
check covers both halves of the move, and `--dry-run` is rejected on the same
terms rather than previewing a resolved outside path.

```bash
# UAT audit — scan all phases for unresolved items
node gsd-tools.cjs audit-uat

# Cross-artifact audit queue — scan `.planning/` for unresolved audit items
node gsd-tools.cjs audit-open [--json]

# Suppress one open audit item — writes a self-invalidating `audit_acknowledged`
# marker; never overwrites the artifact's own `status:` (except `deferred_items`,
# where the marker IS the entry's `status:`). See docs/COMMANDS.md's
# `/gsd-complete-milestone` entry for the full per-category identifier flag table.
node gsd-tools.cjs audit-open acknowledge --category <category> --milestone <version> [--at <date>] <identifier flags…>

# Reverse-migrate a GSD-2 project into the current structure (backs `/gsd-import --from-gsd2`)
node gsd-tools.cjs from-gsd2 [--path <dir>] [--force] [--dry-run]

# Git commit with config checks
node gsd-tools.cjs commit <message> [--files f1 f2] [--files-removed f3 dir/] [--amend] [--no-verify]
```

> `--files-removed <paths>` (#4208): the caller-declared deletions. A `--files` entry that is missing on disk is skipped, never staged as a deletion (#2014) — so a moved file's old path cannot be recorded through `--files` at all, and the only form that recorded a move was a directory entry, which also commits any unrelated file sitting in that directory. Each `--files-removed` entry names a file, or a directory whose tracked-but-absent files are the removals; those paths are staged as deletions and join the commit pathspec. "Tracked" means in the index or in `HEAD`, so a deletion the caller already staged with `git rm` is committed too; "present" is the path itself (`lstat`), so a symlink counts as present even when its target is gone. A file entry that is still present on disk fails the commit closed (`reason: 'staging_failed'`); a path git never tracked is a no-op. Absence alone is not removal: an index entry that is absent from the worktree by design — a submodule gitlink, a skip-worktree (sparse-checkout) path, an assume-unchanged path, an unmerged entry, an intent-to-add (`git add -N`) entry — is never staged as a deletion; under a directory entry it is left alone like a present file, and named directly (by any spelling that resolves to it) it fails closed naming the state. On a staging failure the rollback puts back every index entry this call removed with its recorded mode and blob (`update-index --cacheinfo`), including on an unborn `HEAD` where `git reset` has nothing to restore from; like the addition-side reset it is best-effort — an index that cannot be written reports the staging error, not a clean rollback. `--files` keeps its skip-if-missing contract unchanged. A move is therefore `--files new/path --files-removed old/path`. GSD's own `close_phase_todos` step (`execute-phase.md`) uses exactly that form, naming each moved todo on both sides rather than passing the two directories: a directory entry would also commit an unrelated todo a concurrent session dropped into `pending/` or `completed/` while the phase was closing.

> `--no-verify`: Skips pre-commit hooks. Used by parallel executor agents during wave-based execution to avoid build lock contention (e.g., cargo lock fights in Rust projects). The orchestrator runs hooks once after each wave completes. Do not use `--no-verify` during sequential execution — let hooks run normally.
> `--files <paths>` **staging behaviour**: by default, `--files` runs `git add -- <path>` for each named file before committing. This overwrites any per-hunk staging set up via `git add -p`. The commit ends with a `-- <paths>` pathspec, so files staged outside the `--files` scope are never included (#3061 invariant).

```bash
# Web search (requires Brave API key)
node gsd-tools.cjs websearch <query> [--limit N] [--freshness day|week|month]
```

---

## Capability, Profiling, Estimation, Ledger and Worker Verbs

Run each as `node gsd-tools.cjs <verb>` or `node gsd-tools.cjs query <verb>`. `capability install` and `capability update` are an exception: run them as `node gsd-exec.cjs <verb>`, because `gsd-tools.cjs` refuses them with exit `2`.

A value flag of these verbs given without its value is refused with `Missing value for --name`, with these exceptions, which answer in the command's own words: a flag the command requires, the flags of `estimate-check`, `eval score`, `gap-analysis` and `worktree base-check`, `capability set --gate` and `task is-behavior-adding --task-content`. These are not refused when bare: `git base-branch --is-protected`, which warns and reads an empty branch name; and `--files`, `--deletions`, `--log-file`, `--executor-runtime` and `--note` of `worktree` `create`, `record-agent`, `worker-record` and `worker-complete`, which count as not given when they are the last argument. Those five take the next argument whatever it looks like, so a mistyped flag right after one of them is read as its value.

### Capability lifecycle

Installing, updating and consenting to capabilities. `<spec>` is a capability source; `--shared-file` may be repeated.

No verb writes a `.git` entry or a file below one. No verb replaces a shared file that has content but holds no JSON object. In a project, `capability update` also needs `--yes` for a capability with executable parts when this machine has no consent record of the installed bundle, or you did not accept the source of the update. For a local source, GSD compares the absolute path. A shared file that names `_gsdCapability` but holds no JSON object stops a removal.

| Verb | What it does |
| --- | --- |
| `capability install <spec> [--integrity <sri>] [--scope global\|project] [--yes] [--shared-file <rel>]…` | Install a capability; `--scope` defaults to `global` and `--integrity` is the expected hash of the source. One with executable surfaces needs `--yes`: without it the disclosure is printed, nothing is installed and the exit status is 1. Prints JSON. |
| `capability update (<id> \| --all) [--scope global\|project] [--yes] [--shared-file <rel>]…` | Update one installed capability, or with `--all` every one in the scope; exactly one of the two is required, and `--scope` defaults to `global`. Prints JSON. |
| `capability remove <id> [--purge-data] [--scope global\|project]` | Remove an installed capability; its data is kept unless `--purge-data` is given. A first-party capability with no installed copy is refused. A ledger that names a place outside the folder of the capability is refused. In a project, a removal through a linked `.gsd`, `capabilities` or capability folder is refused. `gsd_run` refuses a removal that changes a settings file of the runtime. `--scope` defaults to `global`. Prints JSON. |
| `capability list [--scope global\|project] [--json]` | Print a JSON array of the first-party and installed capabilities. `--json` is accepted and unused. |
| `capability outdated [--scope global\|project] [--json]` | List every installed capability with its status (`outdated`, `current`, `pinned`, `manual` or `unknown`), as a table, or as JSON with `--json` or `--raw`. Without `--scope`, both scopes. |
| `capability enable <id> [--runtime <r>] [--scope <s>] [--config-dir <path>]` | Turn a capability on in the runtime surface (`.gsd-surface.json`); with `--runtime`, also write its skill files. `--scope` is read only with `--runtime`. |
| `capability disable <id> [--runtime <r>] [--scope <s>] [--config-dir <path>]` | Turn a capability off; the flags are those of `capability enable`. |
| `capability trust list [--scope project] [--json]` | Print the consent records for project-scope capabilities as a JSON array. `--json` is accepted and unused. |
| `capability trust revoke <id> [--project <path>]` | Remove the consent record of a capability for a project, by default the current directory. Prints JSON. |
| `capability state [--config-dir <path>] [--runtime <r>]` | Print each capability's install, surface and hook state as JSON. Writes nothing. |

### Session profiling

Reading session history, and writing artifacts from an analysis of it. Session history is under `~/.claude/projects` unless `--path` names another directory.

| Verb | What it does |
| --- | --- |
| `scan-sessions [--path <dir>] [--verbose] [--json]` | List projects with their session counts, sizes and last activity; `--verbose` adds the sessions, `--json` or `--raw` prints JSON. Writes nothing. |
| `extract-messages <project> [--session <id>] [--limit <n>] [--path <dir>]` | Write the user messages of one project to `extracted-messages.jsonl` in a new temporary directory and print JSON naming the file. `--session` reads one session; `--limit` is a number of sessions, not of messages. |
| `profile-sample [--limit <n>] [--max-per-project <n>] [--max-chars <n>] [--path <dir>]` | Write a sample of messages across projects to `profile-sample.jsonl` in a new temporary directory, taking more from sessions of the last 30 days. `--limit` is the total of messages (default 150), `--max-per-project` the sessions read per project, `--max-chars` the length kept of each message (default 500). |
| `profile-questionnaire [--answers <list>]` | Print the profiling questions as JSON, or, with `--answers` (comma-separated, one per question), the analysis made from them. Writes nothing. |
| `write-profile --input <analysis.json> [--output <path>] [--profile-path <path>]` | Write USER-PROFILE.md from an analysis, with sensitive text in the evidence redacted: to `--output`, else `--profile-path`, else `gsd-core/USER-PROFILE.md` in the runtime's global configuration directory. |
| `generate-dev-preferences --analysis <file> [--output <path>] [--stack <text>]` | Write the `SKILL.md` of the generated `gsd-dev-preferences` skill: at `--output` when given, else under the global skills directory of the runtime (a runtime without one needs `--output`). `--stack` is the text of its stack section and is unused when the analysis comes from the questionnaire. |
| `generate-claude-profile --analysis <file> [--output <path>] [--global]` | Write the Developer Profile section of an instruction file: `--output`, else `claude_md_path` (default `.claude/CLAUDE.md`) or the runtime's own file. `--global` writes the one in the home directory and takes precedence over `--output`. |
| `generate-claude-md [--output <path>] [--auto] [--force]` | Write the managed sections of the instruction file. A file without GSD markers is left unchanged unless `--force` is given; `--auto` keeps sections edited by hand. |

### Planning estimates and project checks

| Verb | What it does |
| --- | --- |
| `estimate-check --tokens <n> [--calibrated]` | Compare an estimate with `workflow.smart_zone_tokens` (default 100000) and print JSON with `over_budget`; the exit status is 0 either way. The calibration factor is applied first unless `--calibrated` says it already was. |
| `estimate-calibration` | Print the current correction factor, whether it applies, the number of samples and the confidence. Writes nothing. |
| `estimate-calibrate` | Rebuild `.planning/estimation-calibration.json` from the estimates and actuals of completed phases. |
| `gap-analysis --phase-dir <dir> [--phase-req-ids <ids>]` | Report which requirement ids and CONTEXT.md decision ids the phase plans do not mention, as JSON, or as a table with `--raw`. `--phase-req-ids` limits the requirements to those ids. Off when `workflow.post_planning_gaps` is `false`. |
| `requirements ready-ids <plan-path> <ids>…` | Read-only: split the ids into `ready` and `blocked`. An id is blocked while another plan of the phase that declares it is unfinished; a gap-closure plan has none ready. |
| `task is-behavior-adding <plan-path> \| --task-content <task>` | Print as JSON whether a task adds behavior: `tdd="true"`, a `<behavior>` block and a non-test source file in `<files>`. `--task-content` must come first. |
| `docs-init` | Print the project context of `/gsd-docs-update` as JSON. Writes nothing. |
| `git base-branch [--is-protected <branch>]` | Print the base branch, or `true`/`false` for whether a branch is protected (`true` when that cannot be verified). `--is-protected` must come first. |
| `run-with-timeout <seconds> [--] <command> [args…]` | Run through `gsd_exec`. Run a command with a wall-clock bound (`0` sets none); the command's own arguments are passed through unchecked. `--json-errors` and `--exit-contract=<v>` are the exception: gsd-tools takes them even after `--`, and the command does not receive them. Exits with the command's status, 124 on timeout, or 2 on a usage error. |
| `agent classify-failure <text>…` | Print the class of an agent failure text as JSON: `quota-exceeded`, `classify-handoff-bug` or `unknown-failure`. |
| `workstream set <name> \| --clear` | Make an existing workstream the active one, or clear it. A name that is invalid or has no workstream is reported in the JSON `error` field. |

### Intel maintenance

These sit beside `intel query` and `intel api-surface`. With intel disabled (`intel.enabled`), each verb here but `patch-meta` and `extract-exports` reports that and does nothing.

| Verb | What it does |
| --- | --- |
| `intel status` | Show for each intel file whether it exists, when it was updated and whether it is older than 24 hours. |
| `intel update` | Print that a refresh is the work of the `gsd-intel-updater` agent. Writes nothing. |
| `intel diff` | List the intel files changed, added or removed since the last snapshot. |
| `intel snapshot` | Write the hashes of the intel files to `.planning/intel/.last-refresh.json`, the baseline of `intel diff`. |
| `intel validate` | Report errors and warnings about the intel files: missing, not JSON, stale or incomplete entries. |
| `intel patch-meta <file>` | Set `_meta.updated_at` of a JSON file to now and raise `_meta.version` by one. |
| `intel extract-exports <file>` | Print the names a JavaScript file exports (CommonJS and ES module forms). |

### Broken-windows ledger

The cross-phase defect register in `.planning/WINDOWS.md`. A usage error reports reason `windows_usage`; other refusals report their own `windows_` reason.

| Verb | What it does |
| --- | --- |
| `windows status` | Print the ledger as JSON; an absent file prints as an empty ledger. Writes nothing. |
| `windows append --kind <kind> --phase <n> --description <text> [--file <path>] [--line <n>]` | Record an open entry; a repeated flag keeps the last value. Kinds: `stub`, `todo`, `fixme`, `skipped-test`, `lint-warning`, `unmet-truth`, `unrun-verify`, `deviation`. |
| `windows fixed <id>` | Mark an open entry fixed. |
| `windows waive <id> <reason>` | Waive an open entry, with a recorded reason. |

### Worktree cleanup and workers

These sit beside the verbs under [Worktree Commands](#worktree-commands). A usage error exits 2.

| Verb | What it does |
| --- | --- |
| `worktree cleanup-wave --manifest <path>` | Merge the branches a wave manifest records into the current checkout and remove their worktrees. Prints JSON; exits 1 when the cleanup is not complete. |
| `worktree reap-orphans` | Remove locked worktrees whose owning process has ended and whose branch is merged into the default branch and whose folder holds no uncommitted work or data found nowhere else, and leftover directories under `.claude/worktrees` that hold nothing unrecoverable; prune stale worktree records. Prints JSON and exits 0. |
| `worktree worker-record --path <worktree> --pid <n> --plan <id> --summary-path <path> [--log-file <path>] [--executor-runtime <r>]` | Write `<worktree>.worker.json` for a running worker. Refused with exit 1 while that record says one is running. |
| `worktree worker-status (--path <worktree> \| --root <dir>)` | Print as JSON the recorded workers of a worktree or of a directory of worktrees; exactly one of `--path` and `--root` is required, and either one without a value is refused. `needsReconciliation` marks a worker recorded as running whose process has ended. |
| `worktree worker-complete --path <worktree> --exit-code <n> [--note <text>]` | Mark the worker's record complete with its exit status. Exits 1 when there is no record. |

---

## Commit Selection, Sub-repo and Reviewer-flag Verbs

These verbs run as `node gsd-tools.cjs <verb>` (or `node gsd-tools.cjs query <verb>`); the [global flags](#command-flags-and-the-cli-surface-manifest) apply.

### `select-revert-commits --range <git-range> (--phase <id> | --plan <id>)`

Selects, from a git range, the commits that belong to one phase or one plan, for `/gsd-undo`. Exactly one of `--phase` and `--plan` is required, and `--range` is required and must not start with `-`; each failure is a usage error. The verb runs `git log --no-merges` over `--range` in the directory it was invoked from (not the main worktree) and reads each subject's declared scope: the `scope` of a `type(scope):` header, with a leading `fixup! ` or `squash! ` or a `Revert "…"` wrapper removed first. A subject with no scope, or no `type:` header, has no declared scope and is never selected.

| Flag | Selects a commit when its declared scope is |
|------|---------------------------------------------|
| `--phase <id>` | the phase id, or starts with `<id>-` (so `3` selects `03` and `03-01`; an all-digit id is zero-padded first; a bracket-style id such as `PROJ-42` is used as given) |
| `--plan <id>` | exactly the plan id, in the two-segment form `NN-MM` (`3-1` is padded to `03-01`). A three-segment id, or a bracket-style phase segment, is refused |

Output: `{selected: [{sha, subject}], classified: [{sha, subject, parsedScope, matched}]}`, `classified` holding every commit in the range with its parsed scope. With `--raw` the output is one `<sha> <subject>` line per selected commit. A `git log` failure (an invalid range, or one that takes more than 15 seconds) is a usage error naming the range.

```bash
node gsd-tools.cjs select-revert-commits --range main..HEAD --plan 03-01
node gsd-tools.cjs select-revert-commits --range HEAD~20..HEAD --phase 3 --raw
```

### `commit-to-subrepo "<message>" --files <path>...`

Commits files in the sub-repositories listed in `sub_repos` of `.planning/config.json`, one commit per sub-repository. The message is required, `sub_repos` must be non-empty, and `--files` is required, each a usage error. Each path is assigned to the sub-repository whose name is the longest prefix of the path (`sub_repos: ["packages", "packages/core"]` sends `packages/core/x.ts` to `packages/core`); a path matching none is reported on stderr and listed in `unmatched`. Each sub-repository that has files in the call must be a git repository of its own. This also applies to a name in `config.json` that the detected folders do not include. The stop applies to each folder name (text) in the list. The list of the active workstream file wins over the root list, also in the older `sub_repos` spelling. If such a folder is not a repository of its own, the verb stops with an error. It then stages nothing, commits nothing and does not change `config.json`. Within each sub-repository the verb stages the named paths (relative to it) and commits only those, never the rest of the index. A path that fails to stage unstages what this call staged and records `staging_failed` (or `staging_timeout`) for that sub-repository.

Output: `{committed, repos: {<repo>: {committed, hash, files, reason?, error?}}, unmatched?}`. `committed` is `true` when any sub-repository committed. A sub-repository that did not commit carries `reason`: `nothing_to_commit`, `staging_failed`, `staging_timeout`, `commit_timeout` or `error`. With `--raw` the output is `<repo>:<hash>` pairs, `skip` standing for a missing hash.

### `pr-subrepo "<message>" --repo <path> --branch <name>`

Puts a sub-repository's tracked changes on a new branch and pushes it, ready for a pull request. The message, `--repo` and `--branch` are required; `--branch` must not start with `-`; `--repo` must resolve inside the project root (an escaping path is refused). The folder must be a git repository of its own. If it is not, the verb stops with an error before it runs `git status`. The verb collects the tracked changes of the sub-repository (untracked files are excluded; a rename counts both paths), refuses when the branch already exists, creates the branch, stages exactly those files, commits them with the message, and runs `git push --set-upstream origin <branch>`. It does not open the pull request.

| Result | Output |
|--------|--------|
| No tracked changes | `{ok: true, repo, branch, committed: false, reason: "nothing_to_commit", files: []}`; no branch is created |
| Pushed | `{ok: true, repo, branch, committed: true, files, commit_hash, remote_url, remote_slug}`; `remote_slug` is the `owner/repo` of a GitHub `origin`, else `null` |
| Staging or commit fails | The branch is deleted and the previous branch restored; the verb exits with an error |
| Push fails | The error names the retry command; the local branch and its commit are kept |

### `quick-tasks-task-json`

```bash
printf '%s' "$DESCRIPTION" | node gsd-tools.cjs quick-tasks-task-json --quick-id <quick_id> --quick-modes <set> --raw
node gsd-tools.cjs quick-tasks-task-json --run <id> --raw
```

Decides whether a `/gsd-quick` task schedules an annotated hook (one whose `executionContexts` lists `quick`, ADR-6178 D3) and writes `<quick_id>-TASK.json` in its task directory only when it does. For every quick-host cell the mode set enables (the `always` cells, plus `discuss` and `validate` cells when those modes are set), the hooks the quick context resolves at the cell's point that match its kind and target count as scheduled. With at least one, it writes `{ schema_version: 1, quick_id, slug, batch_id: null, description, description_truncated }` atomically and prints `{ written: true, task_file, scheduled }`; with none it writes nothing, looks up no directory and prints `{ written: false, task_file: null, scheduled: 0 }`. The description is read from stdin, never from argv. Past 16 KiB of UTF-8 it is cut at a character boundary, `description_truncated` is `true`, and the full text is written first to `<quick_id>-DESCRIPTION.md`. A malformed id or mode set and a missing flag are errors; so are, when a hook is scheduled, a task directory that does not exist (or more than one), an empty or unreadable description, and a task file that already exists (it is written once). The second form takes the task from the run and reads no stdin. Under `--run`, an existing regular task file is no error: the answer is `written: false`. A link, folder or other kind at that path is refused, by this verb and by the annotated render. A run that skips annotated hooks writes nothing and answers `skipped: resumed-run`. It does not check the kind of the task file, because no hook gets the path. When that task has a task file, the answer also holds a `note` for the user.

### `quick-tasks-migrate`

Rewrites the `### Quick Tasks Completed` table of STATE.md into the canonical column set `# | Description | Date | Commit | Status | Directory`. Each legacy column is mapped onto its canonical column; a column with no canonical counterpart, or a second column mapping to an already-filled one, is folded into `Description` as `<column>: <value>`, so no value is dropped. Empty canonical cells are written as `—`. The write goes through the STATE.md writer, which also refreshes the file's frontmatter.

Output: `{ok: true, migrated: true, from: [<legacy columns>], rows: <count>}` after a migration; `{ok: true, migrated: false}` when the table is absent or already canonical; `{ok: true, migrated: false, reason}` when STATE.md is missing (`reason` names the path). The verb is idempotent.

### `review-lane explicit-from-argv [--selected <a,b>] [--run-dir <dir>] [--repo-root <dir>] -- <argument>...`

Tells the review workflows which reviewer lanes the user named. Every token after `--` is compared with the flags each lane declares (the first-party lanes plus installed third-party reviewer lanes; `antigravity` declares both `--antigravity` and `--agy`), and the slugs of the matching lanes are printed as plain text, sorted and comma-joined, with no trailing newline. Output is empty when no token matches. `--selected`, `--run-dir` and `--repo-root` are accepted for parity with the other `review-lane` subcommands and do not affect this one.

```bash
node gsd-tools.cjs review-lane explicit-from-argv -- --claude --agy --all
# antigravity,claude
```

## Update Backup and Restore

The two halves of `/gsd-update`'s user-added-file protection. `detect-custom-files`
lists files that exist inside GSD-managed directories but are absent from
`gsd-file-manifest.json` — the update workflow copies those into
`gsd-user-files-backup/` before the clean-install wipe. `restore-custom-files`
puts them back afterwards.

```bash
# List user-added files the installer would destroy (JSON)
node gsd-tools.cjs detect-custom-files --config-dir <config-dir>

# Plan a restore — reports what would be restored, writes nothing
node gsd-tools.cjs restore-custom-files --config-dir <config-dir>

# Restore the eligible entries
node gsd-tools.cjs restore-custom-files --config-dir <config-dir> --apply
```

`restore-custom-files` emits one entry per backed-up file:

| Field | Meaning |
|---|---|
| `path` | Path relative to the config dir — where the file came from and goes back to |
| `outcome` | `eligible` (plan mode) · `restored` · `already_present` · `skipped_destination_managed` · `skipped_destination_exists` · `skipped_copy_failed` · `skipped_unsafe_path` |
| `warnings` | Advisory `{code, detail}` findings from the compatibility pass; never blocks a restore |

Warning codes: `destination_managed`, `destination_exists`,
`missing_referenced_path`, `missing_referenced_command`,
`frontmatter_missing_field`, `write_failed`.

The compatibility pass runs against the **newly installed** release, so it
catches a backed-up skill that `@`-references a workflow the new version
retired, invokes a `/gsd:` command that no longer exists, or is missing the
`name` / `description` frontmatter its runtime needs.

Three things the restore never does: it never deletes the backup, it never
overwrites a path the new release ships (`skipped_destination_managed`), and it
never overwrites a different file already on disk
(`skipped_destination_exists`). A destination that is already byte-identical to
its backup is reported as `already_present` and left untouched — it counts
toward neither `eligible_count` nor `restored_count`, so a plan run after a
successful restore no longer offers the same file again. Symlinked backup
entries are skipped outright rather than followed (`skipped_unsafe_path`). A
single unwritable entry is reported and the remaining entries still restore.

---

## Worktree Commands

Diagnose and configure the worktree fork base used by Claude Code's `isolation="worktree"` executor dispatch. These commands address the branch-divergence condition described in [Fix the worktree base-mismatch (exit 42) error](how-to/fix-worktree-base-mismatch.md).

```bash
# Check whether the current HEAD has diverged from the worktree fork base.
# Returns JSON: { shouldDegrade, reason, message, headSha, forkRef, forkSha }
node gsd-tools.cjs worktree base-check

# Same check, but against the fork base a worktree this host created was
# actually observed to have (git rev-parse HEAD inside it, before any commit).
node gsd-tools.cjs worktree base-check --observed-fork-base <sha>

# Write worktree.baseRef:"head" into .claude/settings.local.json (no-clobber).
# Returns JSON: { changed, skipped, previous, baseRef, file }
gsd_exec worktree set-baseref
```

**`worktree base-check`** reads `worktree.baseRef` from a three-layer cascade — `.claude/settings.local.json`, then `.claude/settings.json`, then the user/global `settings.json` under `CLAUDE_CONFIG_DIR` (or `~/.claude`) — and compares the current `HEAD` SHA against `origin/HEAD`. Project-level settings take precedence over the user/global layer, so a machine-wide `worktree.baseRef:"head"` set via `/config` is honored when no project override exists. The result names the settings layer that produced the value in `baseRefLayer` (`runtime-local`, `runtime-shared`, `runtime-user`, or `null` when `worktree.baseRef` is set nowhere); a layer whose `baseRef` is not a string is skipped. The layer is provenance only: it does not change `shouldDegrade` or `reason`. A settings layer that cannot be read or parsed is skipped, and the resolver now writes its one-time unusable-config warning to stderr for it; stdout and the verdict are unaffected. The `shouldDegrade` field is `true` when the execute-phase orchestrator will fall back to sequential execution. `--mode` declares who creates the isolated worktree (#3659): `harness-worktree` (the default — the runtime harness forks it) or `orchestrator-worktree` (GSD itself runs `git worktree add` with an explicit start-point). `worktree.baseRef:"head"` is honored by the orchestrator by construction and by the Claude Code harness as measured from all three settings layers (#4588; the #48 finding that the harness did not read the setting predates upstream claude-code#54940); Cursor, the other `harness-worktree` host, is unmeasured. With `"head"` set the check does not compare in either mode unless `--observed-fork-base` is given (below), with one further exception under `harness-worktree` and no observation: when a Claude Code `WorktreeCreate` hook is configured in any of the same three settings files, or one of them does not parse, the hook creates the agent worktree and Claude Code does not apply `worktree.baseRef` to it, so the check compares `HEAD` against `origin/HEAD` as if the setting were absent (#4588). The #4868 prior-worktree observation is **not** consulted on that path: a worktree sitting at `HEAD` records nothing about which creator made it, so one the plain harness left there before the hook was configured would read as evidence for the hook (#4881). Pass `--observed-fork-base` for a trusted verdict on a hook host. Hooks from managed policy settings, a `--settings` file, plugins, agent frontmatter or SDK registrations are not visible to the check; the exit-42 guard remains the backstop for those. `--observed-fork-base <sha>` supplies the fork base a worktree created for a dispatch was actually measured to have (`git rev-parse HEAD` inside it, before any commit — a full 40- or 64-hex sha, case-insensitive; abbreviations are refused because the comparison is exact); when given, it replaces the `origin/HEAD` inference as the fork side of the comparison and `"head"` no longer short-circuits — the verdict then reports a measurement, and a mismatch under `"head"` means the worktree was not forked from HEAD despite the setting. Invalid values for either flag fail closed with an error. Possible `reason` values:

| `reason` | `shouldDegrade` | Meaning |
|---|---|---|
| `baseref-head-bypassed-by-hook` | `true` | `worktree.baseRef:"head"` is set under `harness-worktree` with no fork base observed, but a Claude Code `WorktreeCreate` hook is configured in one of the three settings files (or one of them does not parse, so a hook cannot be ruled out), and `HEAD` differs from the inferred fork base. The hook creates the agent worktree and Claude Code does not apply `worktree.baseRef` to it, so the setting is not trusted; `message` names the file (#4588). The #4868 prior-worktree observation does **not** lift it: a worktree sitting at `HEAD` carries no record of which creator left it there, so one the plain harness created before the hook was configured is indistinguishable from one the hook created (#4881). Only `--observed-fork-base` restores a trusted verdict here. The fallback comparison is not a measurement of the hook: when `HEAD` matches the inferred fork base the check does not degrade, and the exit-42 guard remains the backstop. `--observed-fork-base` gives a measured verdict |
| `baseref-head` | `false` | `worktree.baseRef:"head"` is set and no fork base was observed (and, under `harness-worktree`, no `WorktreeCreate` hook was found in the settings files) — the fork base is the orchestrator HEAD in either mode (by construction under `orchestrator-worktree`; under `harness-worktree` as measured on Claude Code, #4588 — Cursor is unmeasured). The spawn-time `worktree-branch-check` exit-42 guard remains the backstop on a host that does not honor it |
| `baseref-head-ignored-by-harness` | `true` | `worktree.baseRef:"head"` is set but the fork base passed via `--observed-fork-base` differs from HEAD — the worktree was not forked from HEAD despite the setting (in either mode), so the run degrades to sequential (#3659, #4588) |
| `observed-fork-matches-head` | `false` | The fork base passed via `--observed-fork-base` equals HEAD (#4588) |
| `fork-from-head-observed` | `false` | Under `harness-worktree` with no `--observed-fork-base`, a clean linked worktree under `.claude/worktrees/agent-*` sits at the current `HEAD` — positive evidence that this host's worktree creator forks from `HEAD` (#4868). Reached only when `"head"` is absent or not `"head"` — with the setting trusted the check returns `baseref-head` first, and under a `WorktreeCreate` hook with `"head"` set the observation is withheld rather than consulted, because it cannot be attributed to the hook (#4881). Cached per `HEAD` in `.gsd/harness-fork-probe.json`; a dirty worktree, one at another commit, none at all, or a git failure is inconclusive and falls through |
| `head-matches-fork` | `false` | HEAD and the inferred fork base (`origin/HEAD`, or its symbolic-ref fallback such as `origin/next` — reported in `forkRef`) are the same commit |
| `head-diverged-from-fork` | `true` | Branch is ahead of or diverged from the fork base — the inferred `origin/HEAD` (or its fallback), or the `--observed-fork-base` value when one was given (`forkRef: "observed"`) |
| `fork-ref-unknown` | `true` | `origin/HEAD` could not be resolved |
| `no-head` | `true` for exit 128, `false` for exit 0 with empty stdout | Exit 128 is git's definitive "no resolvable HEAD here" answer — not a git repository, or a repository with no commits; no harness worktree can be created, so the check degrades to sequential (#4734), with a `message` explaining why. Exit 0 with empty stdout is ambiguous (git completed without a definitive answer) and stays non-degrading (`headAbsenceVerified` distinguishes the two: `true` / `false`) |
| `head-unresolvable` | `true` | `git rev-parse HEAD` did not return a definitive answer (timed out, `git` missing, or any other non-128 failure) — fails closed rather than being treated as `no-head` |

**`worktree set-baseref`** applies a no-clobber write of `worktree.baseRef:"head"` to `.claude/settings.local.json`. If the file already contains an explicit `baseRef` value other than `"head"`, the existing value is preserved and `skipped:"explicit-other"` is returned. Malformed JSON causes an error rather than a silent overwrite. Both fresh installs and upgrades of GSD Core run this automatically when `workflow.use_worktrees` is enabled (the default); the command is also available for manual use — for example, to apply the setting when worktrees were toggled on after installation, or to re-apply it after a settings change.

### Worktree creation

```bash
# Create an agent worktree and atomically record it in the wave cleanup manifest.
# Returns JSON: { ok, reason, entry, manifest_path } (exit 0), or
#   { ok:false, reason, hint } with a non-zero exit on a rejected/failed create.
node gsd-tools.cjs worktree create \
  --manifest <path> --agent-id <id> --path <worktree> --branch <branch> --base <sha> --root <dir> \
  [--files "<space-separated declared paths>"]
```

**`worktree create`** validates and records the manifest entry BEFORE running any git command, then runs `git worktree add` for the validated `{path, branch, base}`, and only on success finalizes the manifest write — a rejected entry or a failed `git worktree add` never leaves a partially-recorded manifest or an unmanifested worktree on disk. `--root` is **mandatory** (#3050): the fail-closed root-confinement check resolves `--path` and `--root` and rejects (`reason:"path_outside_root"`) unless `--path` resolves strictly inside `--root` — this closes a prior gap where an unconfined `--path` (no `--root` check at all) could point a spawned executor's worktree anywhere on the filesystem. Omitting `--root` fails closed with `reason:"root_required"` rather than silently skipping confinement. All other flags share `worktree record-agent`'s validation rules above (`--branch` namespace, non-empty/non-whitespace `--path`/`--branch`/`--base`, `--agent-id` required). It also accepts the same optional `--files` as `record-agent` (#2596). `--files`/`--deletions` values are whitespace-separated: a value containing a comma is rejected with `reason:"comma_joined_scope"` and a hint naming the space separator, before any git command runs and with nothing written (#6510).

### Wave-manifest recording

The execute-phase orchestrator records each spawned executor's worktree identity into a wave cleanup manifest so the matching `cleanup-wave` reader can later merge and remove exactly those worktrees.

```bash
# Append a validated per-agent entry to the wave cleanup manifest.
# Returns JSON: { ok, reason, entry, manifest_path } (exit 0), or
#   { ok:false, reason, hint } with a non-zero exit on a rejected entry.
node gsd-tools.cjs worktree record-agent \
  --manifest <path> --agent-id <id> --path <worktree> --branch <branch> --base <sha> \
  [--files "<space-separated declared paths>"]
```

**`worktree record-agent`** appends one `{agent_id, worktree_path, branch, expected_base}` entry to an already-initialized manifest, validating every field **at write time using the same rules the `cleanup-wave` reader enforces** — `--branch` must match the disposable `^(worktree-)?agent-[A-Za-z0-9._/-]+$` namespace (accepts both `agent-<id>` and legacy `worktree-agent-<id>`), and `--path`/`--branch`/`--base` must be non-empty. `--agent-id` is required (write-strict), even though the reader treats it as optional. A missing or garbled field — or a duplicate `(worktree_path, branch)` the reader would dedup away — fails loudly with a recovery hint and a non-zero exit **without** writing, instead of appending an under-populated or silently-dropped entry. Whitespace-only `--path`/`--base` are rejected (values are trimmed). The on-disk manifest shape is unchanged unless `--files` is supplied (see below); the reader still re-derives `allowed_bases`, and the orchestrator still initializes the empty `{orchestrator_root, worktrees: []}` shell inline before any agent is recorded. `--files`/`--deletions` values are whitespace-separated: a value containing a comma is rejected with `reason:"comma_joined_scope"` and a hint naming the space separator, and nothing is written (#6510).

`--files` is optional (#2596). When supplied it records the plan's declared `files_modified` — the same whitespace-separated `PLAN_FILES` list the per-plan worktree gate already builds — as an extra `files_modified` array on the entry, and `cleanup-wave` then reports any path the branch committed outside it. A blank or omitted `--files` writes no field at all, leaving the 4-field on-disk shape untouched, and the scope check is simply skipped for that entry: an unrecorded scope means *unknown*, never *declares nothing*. Values are compared against a diff, never opened as paths and never passed to a shell.

`--deletions` is optional (#3003). When supplied it records the plan's declared `files_deleted` — built by the per-plan worktree gate exactly like `PLAN_FILES`, from the plan's own frontmatter — as a `declared_deletions` array on the entry. It is the opt-in the deletions guard reads (see below). A blank or omitted `--deletions` writes no field, leaving the on-disk shape untouched and the guard's original unconditional block in force. Like `--files`, values are compared against a diff and never opened or passed to a shell.

**Intentional deletions (gate, #3003)**

`cleanup-wave` blocks the merge of any executor branch whose diff deletes a file — a net against a mass-deletion accident. A plan whose scope legitimately includes removing a file declares those paths in its `files_deleted` frontmatter, which reaches the entry as `declared_deletions`; the guard then blocks only the deletions **not** in that list.

| Branch deletes | Entry declares | Result |
|---|---|---|
| nothing | — | merges |
| `tests/a.ts` | *(no field)* | **blocked** — unchanged pre-#3003 behavior |
| `tests/a.ts` | `["tests/a.ts"]` | merges |
| `tests/a.ts`, `src/b.ts` | `["tests/a.ts"]` | **blocked**, and the block detail names only `src/b.ts` |
| `tests/a.ts` | `["tests"]` | **blocked** — a directory does not authorize its children |
| `tests/a.ts` | `["*.ts"]` | **blocked** — globs are literal paths here, matching nothing |

Matching is **exact after normalization**: git's C-quoting is decoded, backslashes become forward slashes, and a leading `./` and any trailing `/` are stripped — on both sides. The decode matters more than it looks: with `core.quotepath` at its git default, a path like `tests/é.ts` is reported as the literal `"tests/\303\251.ts"`, which would never compare equal to the plainly-declared path, so a correctly declared deletion of any non-ASCII path would block forever with nothing pointing at the encoding. It is deliberately neither a prefix nor a glob match — either would let one declaration authorize a whole set of deletions, which is the accident the guard exists to catch. A declared path that was not in fact deleted is inert. A blocked entry still isolates: the rest of the wave proceeds (#2852). If the deletion check itself fails the entry blocks on `deletion_check_failed` and is never filtered — a broken check is not an authorization.

A declared deletion is also treated as in-scope by the advisory below, so authorizing a removal does not then warn that the removed path was out of the declared scope. That is done by **subtracting** declared deletions from the advisory's findings, not by adding them to the declared scope it matches against — the advisory reads its scope list with prefix-and-glob semantics, so adding them would quietly give `declared_deletions` a second, wider matching rule than the table above, and `["*.md"]` would go from inert to silencing the advisory entirely. One field, one matching rule, on every surface. Subtraction also means the advisory's activation is unchanged: it still runs only when `files_modified` is recorded, so a plan that declares deletions alone stays as silent as it was before #3003.

One limit worth knowing, shared with `--files` and failing closed: a declared path containing a **space** cannot be expressed, because the flag value is whitespace-separated — such a path splits into fragments, matches nothing, and the entry blocks. Flag values are also read positionally and, apart from the documented comma rejection (#6510), never re-inspected for shape, so a malformed `--deletions --files src/a.ts` records the literal `--files` as the declaration; that is harmless (it is a path git never reports as deleted, so it authorizes nothing) and `--files` still resolves to `src/a.ts` on its own lookup.

**Scope conformance at merge (advisory, #2596)**

When a manifest entry carries a declared `files_modified`, `cleanup-wave` compares the branch's actual committed diff (`HEAD...<branch>`) against it and appends one entry to the result's `warnings` array for every path outside the declared scope, with `code: "scope_out_of_declared"` and the offending `path`. If the diff itself cannot be computed the entry gets a single `code: "scope_check_unavailable"` warning instead, so an unknown result is never mistaken for a clean one. Warnings are also aggregated on the top-level `warnings` array, each tagged with its `branch`.

This is advisory: it does not change `ok`, `reason`, the per-entry `status`, or the exit code, and the merge proceeds either way. Promotion to a hard gate would be a separate, disclosed change.

Two deliberate limits keep it from crying wolf. `.planning/**/*SUMMARY.md` paths are always exempt — the executor writes a SUMMARY by orchestration contract and no plan declares it. Glob patterns are matched by their literal prefix only, so `src/**/*.ts` covers everything under `src/`, and a pattern with no literal prefix (`*.md`) suppresses warnings for that entry rather than reporting every file.

**Merge timeout and a killed merge's residue (#4721)**

The merge step is the one git call in `cleanup-wave` that runs the commit-family hooks (`pre-merge-commit`, `prepare-commit-msg`, `commit-msg`, `post-merge`), so it runs under its own budget — 10 minutes by default (`DEFAULT_MERGE_TIMEOUT_MS`; `deps.mergeTimeoutMs` for callers of the module) — rather than the 10-second timeout that every git call in the wave keeps, apart from this one and `git worktree remove`, which has no time limit (below). (`worktree add` runs `post-checkout` and every ref update runs `reference-transaction`; those are plumbing-cheap and stay on the default.) A repo whose pre-merge hook is a test-suite gate therefore merges instead of being killed mid-hook.

When the merge does exceed its budget the entry blocks on `reason: "merge_timed_out"`, and its `stderr` names the budget, says the hook may still be running, and labels whatever the hook had printed as output before the kill — instead of the old `merge_failed`, which carried that partial output as though it were git's own error. `merge_failed` is otherwise unchanged — a merge git refused, one that conflicted, or one killed by a signal from outside (which the seam reports with the signal, not as a timeout; that case still takes the restore below).

A merge killed while its hook runs has already staged the merged tree into the primary checkout's index but never wrote `MERGE_HEAD`, so `git merge --abort` finds nothing and the mid-merge check (#2852) reads the primary as clean. Left there, a plain `git commit` from the primary would squash the executor's history into a single-parent commit. After a merge that was **killed** — at its budget, or by a signal from outside — and only then, `cleanup-wave` reads the index, runs `git reset --merge` (which restores exactly the paths the merge staged and keeps unrelated unstaged edits), and re-reads it. Each restored path is reported as a `code: "merge_residue_restored"` warning and the wave continues. If the index is still dirty afterwards, or cannot be read at all, each remaining path (or a single `path: null` when the read itself failed) is reported as `code: "merge_residue_left_staged"` and the remaining entries are moved to `pending` — the same repo-level halt an unfinished merge triggers, because every later merge would run against that dirty index.

The kill gate is what makes the staged set attributable to the merge. Before the merge runs, `cleanup-wave` reads the primary checkout (#6917) and blocks the entry as `merge_failed`, naming the clause and paths, when git would refuse the merge over the primary's own uncommitted state: a staged change anywhere, an unmerged path, an unstaged edit on a path the branch changes, or an untracked file at a path the branch adds. Git never runs on that path, so the index and working tree are untouched. The pre-check stands aside and the merge runs as before when a read fails (for example on git older than 2.38). An already-merged branch merges unless paths are unmerged. With autostash on (`merge.autostash`, or `--autostash` in the current branch's `mergeOptions`), staged or unstaged changes do not block; untracked collisions and unmerged paths still do. A merge git *refuses* anyway (`error: Your local changes to the following files would be overwritten by merge`) is the immediate exit a pre-existing dirty index earns, and git's own rollback leaves that index untouched when that rollback succeeds; on that path nothing is read or reset, because anything staged is your own work. The one exception is `merge.autoStash`: git then parks your staged work in `MERGE_AUTOSTASH` and starts anyway, and a merge killed before `MERGE_HEAD` exists never re-applies it. `git reset --merge` moves that autostash into the stash list, and `cleanup-wave` then runs `git stash pop --index` to put it back with its staged state intact. If the pop fails, or the autostash state could not be determined, the entry carries a `code: "merge_autostash_unrestored"` warning (`path: null`) and your work stays in `git stash list`; the index is then re-read, and the wave continues only if it is clean — a pop that left conflict entries behind halts the remaining entries as `merge_residue_left_staged`, since the next merge would fail on unmerged files. A kill that lands once `MERGE_HEAD` exists (inside `commit-msg`, say) is the ordinary abort path: `git merge --abort` restores the tree and re-applies an autostash itself — unstaged, as git does for any aborted autostashed merge — and the residue step finds nothing to do.

Known limit: the kill terminates `git`, not the hook process it spawned. A hook that keeps running and itself stages files after the wave has verified the index clean can re-dirty the primary; the `merge_timed_out` detail says so, and a hook that takes minutes belongs under a larger `mergeTimeoutMs`, not under this recovery.

**Worktree removal and a removal that stalls (#7318)**

`git worktree remove` deletes every file in the checkout, so its time grows with the checkout, build output included. It has no time limit. In `cleanup-wave`, in `reap-orphans` and in the rollback of `worktree create` it is watched instead: every 10 seconds the entries left in the folder are counted, and git is stopped only after 60 seconds in which no count was lower than every count since the counting process started, or in which the folder could not be counted. A folder that cannot be read for a while keeps the count it had when it was last read. A folder that could not be read at the start adds nothing when it can be read later. A count that rises, or falls without passing the lowest one, is not progress, so another program writing into the folder cannot keep a hung git alive. If the counting process dies, a new one takes over. Its first count only replaces the count to get below and never counts as progress; once per stretch without progress, git is not stopped on that first count. A large checkout takes as long as it takes.

In `cleanup-wave`, a stalled removal blocks the entry on `reason: "worktree_remove_stalled"`. The message names the folder and says that it got no smaller, or could not be counted, for 60 seconds, and if git could not be stopped and may still be running. The same reason is reported when GSD loses the process that watches git (it dies or gives no readable answer): the message says so, and git may still be running in that folder, so finish by hand only once it has ended. The merge has landed. Nothing else is done for that entry: no unlock or second removal, no prune, and the branch is kept, because the folder may be partly deleted. The rest of the wave is processed; when a later entry runs `git worktree prune`, the abandoned worktree is locked for that call and unlocked after it, so it stays registered; only GSD's own lock is taken off. The lock's reason starts with the process id of the run. If that run is killed before it unlocks, the next `cleanup-wave` answers `base_mismatch` for an entry whose branch has commits of its own; one without any passes that check and, with a half-removed or missing folder, ends in `branch_delete_failed` until the lock is recovered. `reap-orphans` recovers it once the lock is 5 minutes old, the process is gone and the merge has reached the default branch: `origin`'s, as last fetched, if there is a remote, else the local one (until then the row says `branch_not_merged`, and a remote without `origin/HEAD` ends the pass as `default_branch_unresolved`). It then removes the folder if that is already gone or holds no uncommitted work. A folder that has lost its `.git` gives `remove_failed` and stays, no longer registered: a later run removes it only if it is under `.claude/worktrees` and passes the residue guards of ADR-5812, which keep any folder with a missing, changed or untracked file; otherwise delete it by hand. The branch is kept in every case, for `git branch -d`. If the unlock fails, the message says that the worktree is still locked; if GSD cannot tell whether its lock was written, the message says that the worktree may be locked. To finish by hand, run `git worktree unlock <folder>` (it may say that the worktree is not locked), delete the folder, run `git worktree prune`, then `git branch -d <branch>`. A removal that git refuses, or that a signal from outside ends, is still unlocked and retried, and reports `worktree_remove_failed` if it keeps failing.

In `reap-orphans`, a stalled removal gives a row with `status: "skipped"`, `reason: "remove_stalled"` and a `detail` that names the folder and says why, as above. A run with such a row does not run its final `git worktree prune`; the next run does. Other removal failures stay `remove_failed`, without `detail`.

Before it removes the folder of a dead owner, `reap-orphans` makes the check for uncommitted work that `cleanup-wave` makes (ignored files do not count), except that a tracked file which is only missing does not count, since a removal that stopped partway leaves those. Unlike `cleanup-wave`, it never overwrites a SUMMARY in the main checkout: an uncommitted SUMMARY is copied there only when no file is in its place and nothing else keeps the folder, an equal one counts as copied, and a different one keeps the folder, as does a place in the main checkout that leads into that folder through a link. A folder whose `.git` does not lead to its own entry under `.git/worktrees/` is not checked and is kept (`"cannot_check_status"`); the status check runs with `core.fsmonitor` off. A folder with work gives `reason: "worktree_dirty"`, one whose status cannot be read `"cannot_check_status"`, one whose SUMMARY cannot be copied, or differs from the file in the main checkout, `"summary_rescue_failed"` (the `detail` names the file); each row has a `detail` naming the folder, and the folder, its lock and its branch are kept. A change to a file marked `assume-unchanged` or `skip-worktree` is not seen.

A folder with a clean status is still kept, the same way, when removing it would lose something ([ADR-5812](adr/5812-worktree-residue-removal-guards.md) decisions 3 and 4). An ignored `.env*`, `.secrets` or `.planning/` file gives `"residue_has_user_data"` unless the main checkout holds the same bytes at the same path or it is a SUMMARY that is copied there; in a project that does not commit its planning files, a planning file that has since changed in either place therefore keeps the folder. A repository inside an ignored folder, or a submodule repository in the worktree's git directory (`.git/worktrees/<name>/modules`, checked even when the folder is gone), gives `"residue_contains_repository"`. A folder with more than 200,000 entries, or whose ignored files cannot be listed, gives `"residue_unverified"`, and one that cannot be read in full `"residue_unreadable"`.

---

## Graphify

Build, query, and inspect the project knowledge graph in `.planning/graphs/`. Requires `graphify.enabled: true` in `config.json` (see [Configuration Reference](CONFIGURATION.md#graphify-settings)).

```bash
# Build or rebuild the knowledge graph
node gsd-tools.cjs graphify build

# Search the graph for a term
node gsd-tools.cjs graphify query "<term>" [--budget <N>]

# Show graph freshness and statistics
node gsd-tools.cjs graphify status

# Show changes since the last build
node gsd-tools.cjs graphify diff

# Write a snapshot of the current graph
node gsd-tools.cjs graphify build snapshot
```

User-facing entry point: `/gsd-graphify` (see [Command Reference](COMMANDS.md#gsd-graphify)).

---

## Quick-batch commands

`/gsd-quick-batch` runs these. No verb takes a positional word. An optional value flag given without a value is refused (`Missing value for --name`); an empty value is read as before, and `effective-concurrency --mutating` is capped at 1 unless `--isolation` is `harness-worktree` or `orchestrator-worktree`.

```bash
# Create a batch from a task list
node gsd-tools.cjs quick-batch create --file <path> [--base-revision <sha>] [--options <json>]

# Apply item updates, record the head revision. --updates-file names a file below .planning/
# that holds the updates. --record-head takes HEAD from the checkout. An update entry holds quickId,
# dependsOn, plannedFiles, dispatchedWorktree, dispatchedBranch and dispatchedBase. Other fields are refused.
node gsd-tools.cjs quick-batch update --batch <id> [--updates <json> | --updates-file <path>] [--head-revision <sha> | --record-head]

# --base-revision and --head-revision store the commit id of the value, and refuse a value that git
# does not know.
# Resume a batch. The revision to check (--current-base-revision, or HEAD with --run) must be the
# last recorded head of the batch (else its base revision) or a descendant of it. The recorded value
# must be a full commit id. If it is not, the refusal prints the command that records the present HEAD.
# A recorded empty value is no revision. A recorded head is checked also without a base revision.
# A recorded `HEAD` is accepted while the folder has no commit.
# HEAD and names are read in the checkout of your shell when its repository is that of the project
# folder or of a configured planning.sub_repos folder, linked worktrees included. A folder of the
# project folder with no .git entry up to it counts as the project folder. Create, record, merge and
# resume a batch from the same checkout. If the recorded commit is in another repository, the refusal
# names each folder in quotes. A full commit id of a sub-repo is also a known commit. A
# planning.sub_repos list that cannot be read is refused with the reason. A listed folder answers
# when it is a repository of its own, or when it has no .git entry.
# create, update and resume write nothing from a shell in any other repository, and they name it: a
# submodule, a repository below a listed folder that is not listed itself, or a worktree of a folder
# that holds only a bare repository. Such a folder is not supported in planning.sub_repos for batches. They write nothing
# also when git does not answer for your shell, or in the listed folder in which your shell stands,
# or in the project folder. When another repository does not answer, and no repository has the
# commit, the refusal says that git did not answer and names the folder.
# A lookup never fetches a missing object. `check evaluation-scope` in a partial sub-repo clone can
# report: a needed object is not in this clone.
node gsd-tools.cjs quick-batch resume --batch <id> [--current-base-revision <sha>]

# Record one finished item
node gsd-tools.cjs quick-batch complete --batch <id> --quick-id <id> --description <text> --date <date> --commit <sha> [--directory <dir>]

# Concurrency for this round
node gsd-tools.cjs quick-batch effective-concurrency --jobs <auto|N> --task-count <N> --capacity <N> --isolation <mode> [--mutating]

# Which ready items may merge
node gsd-tools.cjs quick-batch merge-eligible --wave-order <json-array> --ready <json-array>

# Which items to spawn
node gsd-tools.cjs quick-batch spawn-plan --eligible <json-array> --capacity <N> --in-flight <N> [--refused <json-array>]

# Split off items that already ran
node gsd-tools.cjs quick-batch filter-executed --eligible <json-array> --executed <json-array>

# Route a verifier status
node gsd-tools.cjs quick-batch verification-routing --status <passed|gaps_found|human_needed>

# Route a merge outcome
node gsd-tools.cjs quick-batch merge-routing --kind <merged|merge_failed|scope_violation> [--detail <text>]

# Build one cleanup manifest entry
node gsd-tools.cjs quick-batch cleanup-entry --worktree-path <path> --branch <branch> --expected-base <branch> --plan-content <text> [--agent-id <id>] [--allowed-bases <json-array>]

# Parse the text a user typed
node gsd-tools.cjs quick-batch parse-args [--stdin] [--text <text>] [-- <arguments>]
```

---

## Claude orchestration commands

An optional value flag of these verbs given without a value is refused; an empty value is accepted.

```bash
# Whether the Workflow backend applies
node gsd-tools.cjs claude-orchestration detect-backend [--runtime <id>] [--agent-sdk-version <ignored>] [--no-nested-dispatch]

# Emit the Workflow script for a wave manifest
node gsd-tools.cjs claude-orchestration emit-workflow --waves <path> --run-id <id> [--phase-dir <dir>] [--budget <n>] [--executor-model <id>]

# Both in one call
node gsd-tools.cjs claude-orchestration resolve-wave-dispatch --waves <path> --run-id <id> [--runtime <id>] [--agent-sdk-version <ignored>] [--no-nested-dispatch] [--phase-dir <dir>] [--budget <n>] [--executor-model <id>]
```

---

## Check commands

Each `check` verb is a gate or a resolver; see [check gate modules](reference/check-gate-modules.md). A gate takes at most two positional words, because the generic gate dispatch passes a phase and its requirement ids to any gate a hook names. `evaluation-scope` and `predicate` take none; `prohibition-enforcement --json` without a value is refused; `evaluation-scope` needs exactly one of `--phase`, `--phase-dir`, `--plan` and `--quick`.

```bash
# API coverage before verification
node gsd-tools.cjs check api-coverage-verify-pre <phase>

# Whether auto mode is on
node gsd-tools.cjs check auto-mode

# Every decision is covered by a plan
node gsd-tools.cjs check decision-coverage-plan <phase-dir> <context-path> [--context <path>]

# Every decision was honored
node gsd-tools.cjs check decision-coverage-verify <phase-dir> <context-path>

# Decisions are written in the expected form
node gsd-tools.cjs check decision-format [<context-path>] [--context <path>]

# Resolve the commits and files of one unit of work
node gsd-tools.cjs check evaluation-scope [--phase <phase>] [--phase-dir <dir>] [--plan <phase>-<plan>] [--quick <id>] [--since <rev>] [--ref <ref>] [--pathspec <spec>] [--committed-since <date>] [--max-commits <n>] [--milestone-bound] [--include-body] [--include-files] [--commits-only] [--all-branches]

# Gap analysis after planning
node gsd-tools.cjs check gap-analysis-plan-post <phase-dir> [<requirement-ids>]

# Evaluate a gate predicate
gsd_exec check predicate --predicate <json> [--phase-dir <dir>] [--phase-number <n>] [--phase-req-ids <ids>]

# Test-tier prohibition gate
gsd_exec check prohibition-enforcement [<request.json>] [--json <json>]

# Validate a RED evidence record
node gsd-tools.cjs check tdd-red-evidence <record.json>

# Review checkpoint after TDD plans
node gsd-tools.cjs check tdd-review-checkpoint <phase>

# UI gate before planning
node gsd-tools.cjs check ui-plan-gate <phase>

# UI safety gate
node gsd-tools.cjs check ui-safety-gate <phase>

# Codebase drift
node gsd-tools.cjs check verify-codebase-drift

# Context drift
node gsd-tools.cjs check verify-context-drift <phase>

# Schema drift
node gsd-tools.cjs check verify-schema-drift <phase>
```

`check verify-command-paths` and `check verify-failure-directions` are in the [Command Reference](COMMANDS.md#gsd-tools-check-verify-command-paths).

---

## Knowledge Store, Research Cache and Resolver Commands

Every verb below is invoked as `node gsd-tools.cjs <verb> [args]` or `node gsd-tools.cjs query <verb> [args]`; the dotted manifest names (`learnings.list`) and the spaced forms (`learnings list`) are both accepted. Output is JSON unless stated; the [global flags](#command-flags-and-the-cli-surface-manifest) apply.

### `learnings` — the global knowledge store

Learnings are JSON records in `~/.gsd/knowledge/<id>.json` (one file per learning), shared across projects. Each record carries `id`, `source_project`, `date`, `context`, `learning`, `tags` and `content_hash` (SHA-256 of the learning text plus the source project; a second write with the same hash is skipped).

| Verb | Arguments | Output | Behavior |
|------|-----------|--------|----------|
| `learnings list` | none | `{learnings, count}` | Every record, newest first. A malformed file is skipped with a warning on stderr. |
| `learnings query --tag <tag>` | `--tag` required | `{learnings, count, tag}` | Records whose `tags` array contains `<tag>` exactly, newest first. |
| `learnings copy` | none | `{total, created, skipped}` | Copies the current project's learnings into the store. Reads the most recently modified `.planning/phases/*/*-LEARNINGS.md`, falling back to `.planning/LEARNINGS.md`; returns zeros when neither exists. Each `###` item under a `##` category becomes one record (a `##` section with no `###` items becomes one record); tags are the first word of the category plus the words of the item title longer than two characters. `source_project` is the name of the directory that contains `.planning`. Records whose hash is already stored count as `skipped`. |
| `learnings prune --older-than <Nd>` | `--older-than` required, format `<digits>d` (for example `90d`) | `{removed, kept}` | Deletes records older than `N` days. Any other format exits with `Invalid duration format`. |
| `learnings delete <id>` | the record id (`<base36>-<hex>`) | `{id, deleted}` | Deletes one record; `deleted` is `false` when no such file exists. An id that does not match `^[a-z0-9]+-[a-f0-9]+$` exits with `Invalid learning ID`. |

```bash
node gsd-tools.cjs learnings copy
node gsd-tools.cjs learnings query --tag testing
node gsd-tools.cjs learnings prune --older-than 90d
```

### `research-plan`, `research-store get`, `research-store put` — the research cache

The research cache keeps fetched research so a repeated question is not fetched again. A key is a 64-character lowercase hex SHA-256 of the lower-cased, trimmed `ecosystem`, `library`, `version`, `query` and `kind`; `research-plan` computes it, and the store rejects any other key shape.

`research-plan --input <file>` reads a JSON file `{"questions": [{"text", "kind", "library"?, "version"?}], "ecosystem"?}` and prints `{items: [{question, key, cache?, fetch?}]}`. A question with a fresh cache entry yields `{question, key, cache: {hit: true, stale: false}}` and no `fetch`. A cache miss yields `{question, key, fetch: {provider, query}}`; a stale entry yields the same plus `cache: {hit: true, stale: true}`. A question whose `text` is missing or empty is dropped from `items`. `fetch.provider` is the first available provider in the waterfall for the question's `kind`: `docs` → `context7`, `ref`, `jina`, `websearch`; `web` → `exa`, `tavily`, `perplexity`, `brave`, `serply`, `keenable`, `webrouter`, `websearch`; `scrape` → `firecrawl`, `jina`. Any other `kind` uses the `web` waterfall, and `websearch` is the fallback. `context7`, `jina` (unless the `jina` config value is falsy) and `websearch` are always available; `exa`, `tavily`, `brave`, `firecrawl`, `ref`, `perplexity`, `serply`, `keenable` and `webrouter` are available when the config keys `exa_search`, `tavily_search`, `brave_search`, `firecrawl`, `ref_search`, `perplexity`, `serply_search`, `keenable_search` and `webrouter_search` respectively are truthy.

| Verb | Arguments | Output |
|------|-----------|--------|
| `research-store get <key> [--kind <k>]` | 64-hex key; `--kind` optional | `{hit, stale, entry}`; `entry` is `null` on a miss and for a key that is not 64-hex. Both tiers are searched, whatever the entry's source. A file that is not valid JSON, or whose `fetched_at` or `ttl` is invalid, is a miss |
| `research-store put <key> --content <text> --source <s> --provider <p> --kind <k> --confidence <level>` | all five flags required | the stored entry `{content, source, provider, confidence, fetched_at, ttl, kind}` |

`--content` is stored as the string given (a JSON argument is not parsed). The entry lives at `<key>.json` in one of two tiers, chosen by `--source`: `curated` entries go to the user tier `~/.gsd/research-cache/`, every other source to the project tier `.planning/research/.cache/`. The `ttl` is 30 days for `curated` with confidence `HIGH`, 7 days for `curated` with `MEDIUM`, and 1 day otherwise; `stale` is `true` once the entry is older than its `ttl`.

### `classify-confidence`

```bash
node gsd-tools.cjs query classify-confidence --provider <id> [--package <name> --ecosystem <npm|pypi|crates>] [--verified]
```

| Flag | Required | Description |
|------|----------|-------------|
| `--provider <id>` | Yes | The research provider that produced the finding |
| `--package <name>`, `--ecosystem <npm\|pypi\|crates>` | Together or not at all | Look up the package's legitimacy verdict (`OK`, `SUS`, `SLOP`) on its registry and use it as ground truth; giving only one of the two is a usage error |
| `--verified` | No | The finding was corroborated against the official source |

Output: `{provider, package, ecosystem, legitimacyVerdict, verified, confidence}`, with `confidence` one of `HIGH`, `MEDIUM`, `LOW`. Provider authority: `context7` and `ref` are `official`; `jina` and `firecrawl` are `scrape`; `exa`, `tavily`, `perplexity`, `brave`, `serply`, `keenable`, `webrouter` and `websearch` are `web`; any other id is `none`. The first matching rule wins:

| Rule | Confidence |
|------|------------|
| verdict is `SLOP` | `LOW` |
| verdict is `OK` and authority is not `none` | `HIGH` |
| authority is `official` or `scrape` | `MEDIUM` |
| verdict is `OK` (authority `none`) | `MEDIUM` |
| authority is `web` and `--verified` | `MEDIUM` |
| anything else | `LOW` |

### `resolve-package-manager <script>`

Prints, as plain text, the command that runs package script `<script>` with the project's package manager, or nothing when `<script>` is not a plain identifier (`[A-Za-z0-9_][A-Za-z0-9:_-]{0,63}`). The manager is the `packageManager` field of `package.json` (read only when the file is at most 1 MiB), else the first lockfile found in the order `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, else `npm`. `test` prints `<manager> test` except under `bun`; every other case prints `<manager> run <script>`. The name `install` is not a script: it prints the manager's frozen-lockfile install (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable`, `bun install --frozen-lockfile`). The post-merge gate runs it when a wave's merge changed a lockfile, so the build and tests see the merged dependencies; a failed install is reported as its own failure and skips the build and test gates.

### `resolve-granularity <phase-type> [--granularity <coarse|standard|fine>]`

Resolves the planning granularity for a phase type. Precedence: the `--granularity` override (an invalid value exits with `invalid granularity`), then `granularities.<phase-type>` in config, then top-level `granularity`, then `planning.granularity`, then `standard`. Output: `{granularity, phase_type}`, plus `unknown_phase_type: true` when `<phase-type>` is not one of `planning`, `discuss`, `research`, `execution`, `verification`, `completion`. The phase type is required.

### `user-story.validate --story "<text>"`

Checks a user story against `As a [role], I want to [capability], so that [outcome].` Output: `{valid, errors, slots}`, where `slots` is `{role, capability, outcome}` when valid and `null` otherwise. Each failed requirement adds one entry to `errors`: the `As a` opening, the `, I want to` clause, the `, so that` clause, a non-empty value in each slot, and a closing period.

### `project-instruction-file [--runtime <id>]`

Prints, as plain text, the project instruction file a runtime reads: `.claude/CLAUDE.md` for `claude`, `.github/copilot-instructions.md` for `copilot`, `.trae/rules/rules.md` for `trae`, `GEMINI.md` for `antigravity`, and `AGENTS.md` for every other runtime and when `--runtime` is omitted. The retired runtime `gemini` is refused with an error that names its replacement.

## Module Architecture

| Module | File | Exports |
|--------|------|---------|
| Core | `lib/core.cjs` | `error()`, `output()`, `parseArgs()`, shared utilities, compatibility re-exports |
| State | `lib/state.cjs` | All `state` subcommands, `state-snapshot` |
| Phase | `lib/phase.cjs` | Phase CRUD, `find-phase`, `phase-plan-index`, `phases list` |
| Planning Workspace | `lib/planning-workspace.cjs` | Planning seam: `planningDir`, `planningPaths`, active workstream routing, `.planning/.lock` |
| Roadmap | `lib/roadmap.cjs` | Roadmap parsing, phase extraction, progress updates |
| Config | `lib/config.cjs` | Config read/write, section initialization |
| Verify | `lib/verify.cjs` | All verification and validation commands |
| Template | `lib/template.cjs` | Template selection and variable filling |
| Frontmatter | `lib/frontmatter.cjs` | YAML frontmatter CRUD |
| Init | `lib/init.cjs` | Compound context loading for all workflows |
| Milestone | `lib/milestone.cjs` | Milestone archival, requirements marking |
| Commands | `lib/commands.cjs` | Misc: slug, timestamp, todos, scaffold, stats, websearch |
| Model Profiles | `lib/model-profiles.cjs` | Profile resolution table |
| UAT | `lib/uat.cjs` | Cross-phase UAT/verification audit |
| Profile Output | `lib/profile-output.cjs` | Developer profile formatting |
| Profile Pipeline | `lib/profile-pipeline.cjs` | Session analysis pipeline |
| Graphify | `lib/graphify.cjs` | Knowledge graph build/query/status/diff/snapshot (backs `/gsd-graphify`) |
| Learnings | `lib/learnings.cjs` | Extract learnings from phases/SUMMARY artifacts (backs `/gsd-extract-learnings`) |
| Audit | `lib/audit.cjs` | Phase/milestone audit queue handlers; `audit-open` helper |
| GSD2 Import | `lib/gsd2-import.cjs` | Reverse-migration importer from GSD-2 projects (backs `/gsd-import --from-gsd2`) |
| Intel | `lib/intel.cjs` | Queryable codebase intelligence index (backs `/gsd-map-codebase --query`) |
| Context Predicates | `lib/context-predicates.cjs` | `CONTEXT.md` predicate fact-store parser/selector (ADR-1671, #2928) — backs `query context-predicates` and `scripts/gen-context-index.cjs`'s `docs/CONTEXT-INDEX.json` drift guard |
| Ingest Docs | `lib/ingest-docs.cjs` | Dependency-cycle check over the `/gsd-ingest-docs` classifications (#6693) — backs `query ingest-docs.cycle-check` |
| Capability State | `lib/capability-state.cjs` | Capability-state resolver — composes install profile, surface, and config into per-capability `enabled`/`active` view |
| Capability Writer | `lib/capability-writer.cjs` | Capability-state writer (ADR-1213) — write-side inverse; projects `--on`/`--off`/`--gate` onto surface + config substrates then re-resolves |
| Worktree Base Ref | `lib/worktree-base-ref.cjs` | Worktree fork-base detection and `worktree base-check` / `set-baseref` commands (#683) |

---

## Reviewer CLI Routing

`review.models.<cli>` maps a reviewer flavor to a bare model id injected into the CLI's `--model` (or `-m`) flag by the code-review workflow. Set via [`/gsd-config --integrations`](COMMANDS.md#gsd-config) or directly:

```bash
node gsd-tools.cjs config-set review.models.codex    "gpt-5"
node gsd-tools.cjs config-set review.models.agy      "gemini-3.1-pro-preview"
node gsd-tools.cjs config-set review.models.opencode "claude-sonnet-4"
node gsd-tools.cjs config-set review.models.claude   ""   # clear — fall back to session model
```

Slugs are validated against `[a-zA-Z0-9_-]+`; empty or path-containing slugs are rejected. See [`docs/CONFIGURATION.md`](CONFIGURATION.md#code-review-cli-routing) for the full field reference.

## Secret Handling

The search API keys (`brave_search`, `firecrawl`, `exa_search`, `tavily_search`, `ref_search`, `perplexity`, `jina`, `serply_search`, `keenable_search`) are set with `config-set`; `/gsd-config --integrations` asks for `brave_search`, `firecrawl` and `exa_search`. They are written plaintext to `.planning/config.json` but are masked (`****<last-4>`) in every `config-set` / `config-get` output, confirmation table, and interactive prompt. See `gsd-core/bin/lib/secrets.cjs` for the masking implementation. The `config.json` file itself is the security boundary — protect it with filesystem permissions and keep it out of git (`.planning/` is gitignored by default).

---

## Related

- [Commands](COMMANDS.md)
- [Configuration](CONFIGURATION.md)
- [Architecture](ARCHITECTURE.md)
- [Fix the worktree base-mismatch (exit 42) error](how-to/fix-worktree-base-mismatch.md)
- [docs index](README.md)
