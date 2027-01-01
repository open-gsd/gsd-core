# JSON Error Mode — `gsd-tools` Structured Errors

## Overview

`gsd-tools` supports a **JSON error mode** that emits most errors as structured
JSON objects on stderr instead of free-form text.  This is the recommended
surface for tests and tooling that need to assert on error types without
grepping raw text (see `CONTRIBUTING.md` — "Prohibited: Raw Text Matching on
Test Outputs"). Usage errors are an intentional exception — see the
`ExitError` carve-out below.

> **This page describes one of two failure channels.** A second, equally
> intentional one reports conditions in the **result payload on stdout with
> exit 0**. A caller that branches on exit status alone will not see it. Read
> [Degraded results vs faults](#degraded-results-vs-faults--read-this-before-writing-a-caller)
> before writing anything that consumes `gsd-tools` output.

## Activating

Either flag or env var activates the mode:

```bash
# Flag (preferred in test code):
node gsd-tools.cjs --json-errors <command> [args]

# Env var (preferred for shell wrappers and CI):
GSD_JSON_ERRORS=1 node gsd-tools.cjs <command> [args]
```

## Wire format

On any error, exactly one JSON line is written to **stderr** and the process
exits with code 1:

```json
{ "ok": false, "reason": "<error_code>", "message": "<human text>" }
```

Fields:

| Field     | Type    | Description |
|-----------|---------|-------------|
| `ok`      | `false` | Always `false` for error objects. |
| `reason`  | string  | Typed reason code from the taxonomy below. |
| `message` | string  | Human-readable description (may change; do not assert on it). |

### `ExitError` carve-out (plain text, not JSON)

Usage errors and explicit exit-code signals take a **different path**: they
throw `ExitError` (`src/cli-exit.cts`), which `runMain` catches *before* the
JSON-envelope branch. An `ExitError` writes its `message` as **plain text**
to stderr (not a JSON object) and exits with the error's own `code` (which
may differ from 1). This is intentional — usage messages are operator-facing
prose, not structured failures.

If you are testing a usage/flag error, do **not** parse stderr as JSON;
assert on the exit code and (if needed) the plain-text message. The
"parse stderr as JSON" guidance below applies only to the structured-envelope
branch (non-`ExitError` failures).

> **Which tools honor this.** Both surfaces that run `runMain` do: the compiled
> `gsd-core/bin/lib/cli-exit.cjs` and the `scripts/lib/cli-exit.cjs` that the
> repo's own `scripts/**` tooling requires. Before [#3904](https://github.com/open-gsd/gsd-core/issues/3904)
> the latter was a separate hand-written copy that never gained the
> structured-envelope branch, so a `scripts/`-side tool failing unexpectedly
> printed a raw stack trace even under `--json-errors`. It is now generated from
> the same source and byte-compared by `npm run lint:generated-sync`, so the two
> cannot answer differently again.

## Degraded results vs faults — read this before writing a caller

`gsd-tools` has **two** ways of telling you something went wrong, and they use **different exit
codes**. The wire format above describes only one of them. If you write a caller that branches on
exit status alone, you will silently miss the other.

| | **Fault** | **Degraded result** |
|---|---|---|
| Produced by | `error(message, reason)` | `output({ error: … })` |
| Stream | **stderr** | **stdout** |
| Exit code | **1** (`wrong_launcher`: **2**) | **0** |
| Shape | `{ "ok": false, "reason": …, "message": … }` | the command's ordinary result object, with an added `error` key |
| Honors `--json-errors` | **yes** | **no** — it is a payload, not an error envelope |
| How a caller detects it | exit code | **inspect the payload** |

A **degraded result** means: *the command ran to completion and is reporting a condition through its
result.* It is not a process failure. The command succeeded at the job of determining that, for
example, the artifact you asked about is absent.

```console
$ gsd-tools state-snapshot          # in a project with no STATE.md
{
  "error": "STATE.md not found"
}
$ echo $?
0
```

Some verbs return a companion result alongside the key, which is the shape that makes the intent
clearest:

```console
$ gsd-tools roadmap get-phase 1              # no ROADMAP.md
{
  "found": false,
  "error": "ROADMAP.md not found"
}
$ echo $?
0
```

This is a **ratified contract**, not an accident — see
[ADR-2980](adr/2980-payload-carried-error-is-a-degraded-result.md) for the decision and the blast
radius that drove it. It applies to **64 call sites across nine modules** — `state`, `verify`,
`workstream`, `frontmatter`, `commands`, `template`, `phase`, `roadmap`, and `gsd2-import`.
(Issues #2966 and #2980 record this as "42 sites"; that figure counts only the sites where `error`
happens to be the object's first key. ADR-2980 itself re-derived the population as "60" by
brace-matching; a further AST re-measure for [#3912](https://github.com/open-gsd/gsd-core/issues/3912)
found the true current count is 64 — the same nine modules, with `frontmatter`, `phase`, and
`roadmap` each having grown since. See ADR-2980's amendment for the breakdown.)

### Writing a correct caller

The obvious shell form is **wrong** for a degraded result:

```sh
# WRONG — the process exits 0, so this branch never runs
if ! gsd-tools state-snapshot > snap.json; then
  echo "failed"
fi
```

Check both channels — the exit code for faults, the payload for degraded results:

```sh
if ! out=$(gsd-tools state-snapshot); then
  echo "fault (exit non-zero)" >&2      # error() path
  exit 1
fi
if err=$(printf '%s' "$out" | jq -er '.error // empty'); then
  echo "degraded: $err" >&2             # output({error}) path
fi
```

### Four things that will surprise you

1. **`--json-errors` does nothing here.** It governs `error()` only. A degraded result is
   byte-identical with and without the flag, and still exits 0.
2. **`--raw` is not uniform on this path.** Most sites pass no raw value, so `--raw` still yields
   the JSON object rather than bare text — but eleven sites do pass one and behave differently.
   Do not infer either behavior from `--raw` alone; check the verb.
3. **Not every degraded result is an absent artifact.** A missing required argument is reported the
   same way — `gsd-tools state resolve-blocker` with no `--text` returns `{"error":"text required"}` and
   exits 0. So is unusable input: `gsd-tools state advance-plan` against a STATE.md it cannot parse
   returns an `{"error": …}` naming the plan-position shapes it accepts (the list is derived from
   `STATE_FIELD_SCHEMA.current_plan.acceptedShapes`, so do not quote it verbatim), also exit
   0. **The exit code does not distinguish absent from malformed from misinvoked** — see ADR-2980's
   Consequences, where this is recorded as a known cost.
4. **`message`/`error` text is not stable.** Assert on structure and on typed `reason` codes, never
   on prose. The rule in "Writing tests" below applies to both paths.

### Which one should new code use?

Prefer the **fault** path, or a result with a named field. ADR-2980 ratifies an existing population;
it is not a license to add a 61st `output({ error: … })` site. Where a verb needs to report a
non-fatal condition in its payload, prefer the shape `state update-progress` already uses — a named
field plus a reason, with no overloaded `error` key:

```console
$ gsd-tools state update-progress            # STATE.md present, no Progress field
{
  "updated": false,
  "reason": "Progress field not found in STATE.md"
}
```

## Outcome declaration and the versioned exit contract (ADR-3889 §4, #3912)

Both failure channels above now **declare an outcome** on every terminating path, per
[ADR-3889](adr/3889-process-exit-contract.md). Declaration is unconditional; whether it changes the
observed exit code depends on which **exit-contract version** the process is running under.

Turn on `v2` with either `--exit-contract=v2` or `GSD_EXIT_CONTRACT=v2` (a flag beats the env var if
both are given). Absent either, the process runs `v1` — today's default and, for every existing
caller, byte-identical to pre-#3912 behavior. See
[Adopt the v2 exit contract](how-to/adopt-the-v2-exit-contract.md) for a worked migration.

### `error(message, reason)`

`error()`'s `reason` argument now maps onto a declared outcome name (`USAGE`, `NO_INPUT`,
`UNAVAILABLE`, `INTERNAL`, or `FAIL`) via a fixed table over every `ERROR_REASON` member.

- **Under `v1`, the mapping is recorded but never projected.** `error()` still throws
  `ExitError(1)` unconditionally, exactly as before — stderr and the exit code are byte-identical to
  every prior release. The one exception is `wrong_launcher`, which exits `2` under each version.
- **Under `v2`, the mapping is projected through the exit-code registry.** `error()` throws
  `ExitError(exitCodeFor(<mapped outcome>))` instead of a hardcoded `1` — so, for example, a call
  with `ERROR_REASON.SDK_MISSING_ARG` or `ERROR_REASON.SDK_UNKNOWN_COMMAND` exits `64` (`USAGE`)
  under `v2`, and one with `ERROR_REASON.CONFIG_KEY_NOT_FOUND` exits `66` (`NO_INPUT`).
- **Most call sites are unaffected either way.** 226 of the 278 `error()` call sites in the repo
  pass no `reason` at all, defaulting to `ERROR_REASON.UNKNOWN`, which maps to the generic `FAIL`
  outcome (exit `1`) under both versions.

### `output({ error: … })` — a degraded result is also a declared outcome

The degraded-result idiom above now declares the outcome `DEGRADED` whenever `output()`'s payload
carries a **serializable** `error` value — any key order, and regardless of that value's own
truthiness (`0`/`null`/`''` all count). The one exclusion: `{ error: undefined }` does **not**
declare `DEGRADED`, because `JSON.stringify` (the exact serializer `output()` uses) drops an
object property whose value is `undefined` before it ever reaches the wire — a payload built that
way reaches the caller as `{}`, with nothing to be degraded about.

- **Under `v1`, `DEGRADED` projects to `0`** — deliberately: this is ADR-2980's compatibility
  boundary, pinned so all 64 ratified sites keep exiting `0` byte-for-byte.
- **Under `v2`, `DEGRADED` projects to `80`** — looked up from the exit-code registry, never
  hardcoded, so a future re-allocation of `DEGRADED`'s number cannot silently desync this doc from
  the shipped table.

### Precedence — what code a void-returning command actually exits with

A command's `main()` can end up producing a code from more than one source. The order, highest
precedence first, is:

1. **An explicit `main()` return** (a number or a registered outcome-name string) — always wins.
2. **A non-zero `process.exitCode` `main()` already set directly** before returning — wins over
   anything declared through `output()`. This is what keeps `state validate --strict` correct: it
   sets `process.exitCode = 1` itself on a missing `STATE.md`, and a `DEGRADED` declared earlier in
   the same call must not clobber that `1` back down to `DEGRADED`'s `v1` projection of `0`.
3. **The declared outcome pending from `output()`** — consulted only when neither of the above set
   anything.
4. Otherwise the process exits `0`.

**Projection may only ever set a code, never lower one.** A prior review pass concluded the pending
declaration was fail-closed by construction; it was not — without rule 2 above, `state validate
--strict` briefly exited `0` on a case that must exit `1`. If you add a new call path that sets
`process.exitCode` directly, check it still wins over a later `output({error})` in the same
invocation.

**The declaration does not accumulate across calls.** `output()`'s declaration follows
last-write-wins: a clean payload clears a prior `DEGRADED` declaration in the same invocation, and
`runMain` clears the cell on every exit regardless of which branch produced the final code, so a
later `runMain` call in the same process never inherits a stale declaration.

### Gate verbs — the exit status follows the verdict (#5170)

A gate verb declares its outcome from the verdict it built, through one total function
(`gateExitOutcome`), never by choosing a code itself. Two modes:

- **Status mode** — callers branch on `$?`: `phase uat-passed`, `verify artifacts`,
  `verify plan-structure`, `verify phase-completeness`, `verify references`, `verify commits`,
  `verify key-links`. A positive verdict exits `0`, a negative one `1` (the JSON is unchanged and
  still authoritative), a scope that was read and is genuinely empty exits `66` (`NO_INPUT`), and a
  verb that **could not look** exits `69` (`UNAVAILABLE`).
- **Payload mode** — the verdict is read from stdout and a non-zero exit means the command failed:
  every `check <verb>` and the three drift verbs `verify schema-drift`, `verify codebase-drift` and
  `verify context-drift` (the capability gate dispatch routes a non-zero exit by `onError`, so a
  blocking verdict must stay exit `0`). Only "could not look" exits `69`. The full exit table and
  verb list are in [CLI Tools: Gate verb exit statuses](CLI-TOOLS.md#gate-verb-exit-statuses-5170).

`69` is never a pass and never `0`: an unreadable file, an unresolvable phase, a path that cannot be
examined. A document that exists but is empty was read (`found ''`), so it is not "File not found".

## Error code taxonomy

Codes are frozen constants in `src/io.cts` (compiled to `gsd-core/bin/lib/io.cjs`) under
`ERROR_REASON`.  Tests must assert on `reason` values (stable), not `message`
text (unstable).

### Dispatch errors (gsd-tools routing layer)

| Code | When emitted |
|------|-------------|
| `sdk_unknown_command` | Unknown top-level command (`gsd-tools bogus-cmd`) |
| `sdk_unknown_command` | Unknown dotted command (`gsd-tools foo.bar` where `foo` is not a known command) |
| `sdk_unknown_command` | Unknown subcommand within a domain (e.g. `gsd-tools intel bogus-sub`) |
| `sdk_missing_arg` | Required argument omitted by an SDK-level guard |
| `sdk_fail_fast` | SDK fail-fast policy triggered |
| `wrong_launcher` | `gsd_run` or `gsd-tools` got a verb that only `gsd_exec` runs. Nothing runs. Also when a `gsd_run` call names a place that `gsd_run` does not write. Also when a `gsd_run capability remove` call would change a settings file of the runtime. A handler can refuse a later write, and then an earlier write of the same call stays. The exit code is 2 for a verb or a named place. The message shows the call to use. When it cannot show that call exactly, for example with a line break in an argument, it names the launcher only. |

When a `sdk_unknown_command` error is for a verb that this version does not have, `message` ends with one more line. The line starts with a line break.

```text
gsd-core <version> does not have "<verb>". If the installed text is newer than the tools, update: npx -y @opengsd/gsd-core@latest
```

The line omits the version when the tools cannot read it. A call that has a known verb and bad arguments does not get the line.

### Usage / flag errors

| Code | When emitted |
|------|-------------|
| `usage` | `--pick` flag used without a following value |
| `usage` | Version flag (`--version`, `-v`) which gsd-tools never accepts |
| `usage` | Top-level no-args invocation (usage text) |
| `usage` | A declared command given a flag it does not take, a positional word it does not take, a required flag missing, a flag without the value it needs, or a `single` flag twice (see [the rejection table](CLI-TOOLS.md#command-flags-and-the-cli-surface-manifest)) |
| `usage` | `init` phase verbs, `state` and `phase` commands given two different phases in one call; `init todos` given two different areas |
| `usage` | A `phase` subcommand given a flag it does not take (`phase <verb> does not support --x`, `--json` on `phase insert` included), and `init` phase verbs given `--phase` without a value |

The commands of the `init`, `state`, `phase`, `phases`, `roadmap`, `verify`, `validate`, `verification`, `milestone` and `audit` families are declared since #6088: an undeclared flag or a stray word there is refused instead of ignored, and `phase <verb> does not support --x` and a missing `init … --phase` value report `usage` where they reported `unknown`. A message that the handler itself raises after parsing, such as `phase number required (positional or --phase N)`, keeps the reason it had.

The `quick-batch`, `claude-orchestration`, `refactor`, `graphify` and `check` families are declared since #6089 and refuse an undeclared flag or a stray word with `usage`. A handler's own message keeps its reason, such as `refactor_usage` or `emit-workflow requires --waves <path>` (`unknown`).

Every remaining command is declared since #6090 and refuses an undeclared flag, a stray word, or a flag without the value it needs. The reason is `usage`, except for `windows`, which reports `windows_usage`. A `worktree` refusal exits 2; `worktree base-check` given a bad `--mode` or `--observed-fork-base` now answers that way too, with no stack trace.

### `--pick <field>` errors (ADR-3473 §8.4, #3884)

| Code | When emitted |
|------|-------------|
| `pick_field_absent` | `--pick <field>` names a field that does not exist in the command's JSON output (missing key, out-of-range index, a partially-missing dotted path, or a non-object JSON root) — see [CLI-TOOLS.md's `--pick` contract](CLI-TOOLS.md#--pick-field-contract) |
| `pick_output_not_json` | `--pick <field>` is combined with a command whose output is not JSON (including `--raw` output) |

### Config errors (`config-get`, `config-set`, `config-ensure-section`, `config-save-defaults`)

| Code | When emitted |
|------|-------------|
| `config_key_not_found` | `config-get` for a key that is absent from the config file |
| `config_no_file` | Config operation when `.planning/config.json` does not exist |
| `config_parse_failed` | Config file exists but is not valid JSON, or `config-get --all` / `config-set` / `config-set-model-profile` / `migrate-config` find that it does not hold a JSON object (an array, a string, a number or `null`); `config-set`, `config-set-model-profile` and `migrate-config` also refuse one that is not valid UTF-8; these commands also report a file they cannot read; also `config-save-defaults` for `__proto__`, `prototype` or `constructor` as an entry the schema accepts (`model_overrides.constructor`, `agent_skills.constructor`), which the prototype-pollution guard then refuses. Where the schema accepts no such key (a setting or section name, an entry of `models` or `phase_commit_docs`) they are unknown keys (`config_invalid_key`) |
| `usage` | `config-save-defaults` for settings that are not one JSON object (an empty or blank argument included), that give both spellings of one setting (`commit_docs` and `planning.commit_docs`), or that give `commit_docs` or `search_gitignored`, under either spelling, a value that is neither a boolean nor `null` (an object that holds only empty objects, `{}` included, sets nothing and is not refused), or `parallelization` a value that is neither a boolean, an object nor `null`, a malformed number such as `context_window`, an extra argument, or an unknown flag; nothing is written. A `commit_docs`, `search_gitignored` or `parallelization` refused for its type carries `key`, `expected` (the accepted types besides `null`) and `got` (the value as text) (#5681) |
| `config_invalid_key` | `config-set` for a key outside the allowed whitelist; `config-save-defaults` for a key that is not a known setting, is written dotted (`workflow.research` rather than nested), or gives a section a scalar. The error carries `key`, and `suggestion` for a known misspelling; for a dotted key or a scalar section it carries `verb`, the command that refused it, and for a scalar section `expected` (`["object"]`) |
| `config_defaults_invalid` | `config-save-defaults` when `$GSD_HOME/.gsd/defaults.json` exists but cannot be read (for example, permission denied), is not a regular file (a FIFO or device), is larger than 1 MiB, is not valid JSON, is not a JSON object, is a link whose target cannot be resolved, disappears while it is read, or is nested too deeply to merge into; the store is left as it was (#5681, #5759) |
| `config_defaults_write_failed` | `config-save-defaults` when writing the merged store fails, or when the merged store, written as 2-space JSON, would be larger than 1 MiB; the store is left as it was (#5681, #5759) |
| `config_defaults_lock_unavailable` | `config-save-defaults` when the installer lock on `$GSD_HOME/.gsd/` cannot be taken within 30 s, for example while another install or save holds it; the error carries `lock_path`, `holder_pid` when the lock names an owner, and `holder_since` when it records one. The message says to remove the lock file when no install or save is running (a lock that names no owner is never reclaimed) or, when it names an owner, when that pid is not running. Nothing is written (#5681) |
| `lock_unavailable` | A command that writes under `.planning/` cannot take its `.lock` file: a running process holds it, it cannot be read, or it cannot be created. The message says which and names the file. Nothing is written (#7517) |
| `config_defaults_lock_release_failed` | `config-save-defaults` saved the store but could not release the lock; the error carries `saved`, `created`, `path` and `skipped` (#5681) |

### Phase / workflow errors

| Code | When emitted |
|------|-------------|
| `phase_not_found` | Phase directory lookup returns no match |
| `summary_no_planning` | Summary operation when no `.planning/` directory exists |
| `quick_resume_not_found` | `init.quick --resume <slug>` found no quick task directory named `<quick_id>-<slug>` (or a legacy `YYYYMMDD-<slug>` or three-digit `NNN-<slug>`) |
| `quick_resume_ambiguous` | `init.quick --resume <slug>` found more than one task directory for the slug; `matches` lists them, sorted, and nothing is picked |
| `quick_task_dir_not_found` | `loop render-hooks --context quick` or `quick-tasks-task-json` found no task directory for the quick id |
| `quick_task_dir_ambiguous` | the same commands found more than one task directory for the quick id |
| `quick_task_unreadable` | the same commands could not read the quick directory, the task's `TASK.json` or the description on stdin; `code` is the filesystem error code |
| `quick_task_file_exists` | `quick-tasks-task-json` found a `<quick_id>-TASK.json` already written; it is written once |
| `quick_task_write_failed` | `quick-tasks-task-json` could not write the task's files; `code` is the filesystem error code |
| `review_scope_plan_not_found` | `review-scope select` was given a `--plans` id that no live plan of the phase has; `missing` lists every such id and `available` the phase's plan ids |
| `review_scope_plan_ambiguous` | `review-scope select` was given a short plan id that matches more than one plan; `token` is the id and `matches` the plans it names |
| `review_scope_plan_name_clash` | two plan files in the phase have the same id after Unicode (NFC) normalization; any `review-scope select`, scoped or not, refuses before reading a plan. `plan` and `matches` name them, and the message lists each file with non-ASCII escaped as `\uXXXX` and tagged `NFC`, `NFD` or `neither NFC nor NFD`; rename one |
| `review_scope_empty` | `review-scope select` with `--gaps` and/or `--unexecuted` selected no plan; `scope` names the filter |
| `review_scope_unreadable` | `review-scope select` could not list or read the phase's plans, or a plan is a symbolic link, resolves outside the phase directory, is not a regular file, exceeds 1 MiB or has an id outside letters, combining marks, digits, `.`, `_`, `+`, `/`, `-`, or holding an invisible (default-ignorable) character (`plan` names it); or `review-scope carry` or `append` could not read `--reviews-file` or `--block-file` as a regular file of at most 4 MiB |
| `review_scope_append_refused` | `review-scope append` will not append the carried block: `--reviews-file` or `--block-file` is missing, `REVIEWS.md` already ends in a carried prior-review section, holds another prior-review marker line outside a code block, or ends inside an unclosed code block, or the result would not read back with exactly the block's entries; the file is unchanged |
| `review_scope_write_failed` | `review-scope append` could not replace `--reviews-file` with the appended text; the file is unchanged |
| `plans_no_line` | `state begin-phase --plans N` on a STATE.md with no `Total Plans in Phase:` field and no `Plan:` line in `## Current Position` to record the count; nothing is written. Add the field, or run without `--plans`. |
| `verification_status_invalid` | A phase's `*-VERIFICATION.md` frontmatter `status` is outside the closed set `passed \| gaps_found \| human_needed` (for example `verified`, `Passed`, `stale`, or a non-string value). Emitted, with stdout empty, by every surface that reads the report — `verification status`, `phase uat-passed`, `phase complete`, `roadmap analyze`, `state sync`, `planning inspect`, `init *`, `smart-entry`, `audit-open`, `audit-uat`. The message names the report file, the value, and the accepted values, and states the recovery: set the report's `status:` to an accepted value, or delete the report and re-run the phase's verification. `validate health` reports the file as warning `W030` instead (#5118) |
| `milestone_gate_blocked` | `milestone complete --confirm` re-checked every blocking `ship:pre` predicate gate and at least one blocked. A gate with `onError: halt` that could not be evaluated also blocks. The check skips `security` and `broken-windows`, which `ship.md` enforces. It runs once per milestone phase when the phases are readable. Carries `blocked: [{cap_id, phase, reason, gate_message, details}]`, one entry per blocking gate and phase. `phase` is `*` when the milestone window is unreadable or the milestone has no phase directory. `reason` is `predicate_blocked` (the gate ran and blocked) or `unevaluable` (the gate could not run). It is `window_unreadable` when the phase set could not be resolved. `gate_message` is raw command output (untrusted, so treat it as data). `details` is the gate's structured details, `null` when the gate was not run. When a gate was skipped or could not be checked, it also carries `gate_warnings`. Nothing is changed and `--force` does not bypass it. `--dry-run --check-gates` reports the same list as `would_refuse` (#5482) |

### Estimate errors

| Code | When emitted |
|------|-------------|
| `estimate_phases_unreadable` | `estimate-calibrate` when `.planning/phases/` exists but could not be read (EACCES/EIO) — refused rather than silently rebuilding calibration from a phantom empty sample set (#3882, ADR-3473 §8.5) |

### Graphify errors

| Code | When emitted |
|------|-------------|
| `graphify_no_graph` | Graphify query or diff when no graph has been built |
| `graphify_invalid_query` | Graphify query with a malformed query string |

### Hook / security errors

| Code | When emitted |
|------|-------------|
| `hooks_opt_out` | Hooks are disabled via opt-out config |
| `security_scan_failed` | Security scan produced a finding that blocks the operation |

### Fallback

| Code | When emitted |
|------|-------------|
| `unknown` | All other errors without a specific reason code assigned |

## Writing tests

For **non-usage** errors (the structured-envelope branch), parse stderr with
`JSON.parse` and assert on typed fields.  Never use `.includes()`, `.match()`,
or regex on the raw error string.

```js
// CORRECT: parse then assert on typed field
const result = runGsdTools(['--json-errors', 'bogus-command'], tmpDir);
assert.strictEqual(result.success, false);
const err = JSON.parse(result.error);
assert.strictEqual(err.ok, false);
assert.strictEqual(err.reason, 'sdk_unknown_command');

// WRONG: text matching (banned by lint-no-source-grep policy)
// assert.ok(result.error.includes('Unknown command'));
```

## Adding a new error code

1. Add the constant to `ERROR_REASON` in
   `src/io.cts` (snake\_case, prefixed by subsystem).
2. Pass it as the second argument to `error()` at the call site.
3. Add a row to this document.
4. Add a test asserting the new `reason` code via `JSON.parse`.
