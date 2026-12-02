# Gate predicates (reference)

> **Diátaxis quadrant:** Reference. This is the canonical specification of the
> capability gate `check.predicate` evaluation path. For a step-by-step
> authoring guide, see [How-to: add a command-exit-zero gate](../how-to/command-exit-zero-gate.md).

A capability gate's `check` block carries exactly one of three shapes
(`query`, `predicate`, `agentVerdict`), enforced by the registry validator
(`capability-validator.cjs:validateGate`). This page documents the
**`predicate`** shape and the kinds the built-in evaluator recognises.

## Declaration

```json
"gates": [
  {
    "point": "<loop-point>",
    "check": {
      "predicate": {
        "kind": "<kind>",
        "<kind-specific fields>"
      }
    },
    "when": "<config-key>",
    "blocking": true,
    "onError": "halt"
  }
]
```

The gate envelope (`point`, `when`, `blocking`, `onError`) follows the standard
contract documented in ADR-0894 (capability declaration format) and the
`Loop Host Contract` glossary entry in `CONTEXT.md`. This page covers only
`check.predicate`.

## Evaluation path

1. The loop-resolver (`gsd-tools loop render-hooks <point>`) renders the active
   gate hook (including its `check.predicate` declaration) to the workflow.
2. The workflow gate-dispatch reads the hook in-context and, when the `check`
   shape is `predicate`, runs:
   ```bash
   gsd_run check predicate --predicate '<predicate JSON>' [--phase-dir …] [--phase-number …] [--phase-req-ids …] --raw
   ```
3. `check-command-router.cts:cmdCheckPredicate` parses the predicate, builds the
   production subprocess binding, and calls
   `gate-predicate-evaluator.cjs:evaluatePredicate`, which dispatches by
   `predicate.kind`.
4. The evaluator returns the standard gate envelope:
   ```json
   { "block": <bool>, "message": "<string>", "details": { … } }
   ```
5. The workflow applies the **two-step gate contract** unchanged:
   - **Step 1** — if the check command itself failed (non-zero exit, e.g. a
     malformed predicate / unknown kind), route per `onError` (`halt` or `skip`).
   - **Step 2** — if the command succeeded, a `blocking: true` gate halts on
     `block: true`; an advisory gate shows `message` and continues.

## Built-in kinds

### `command-exit-zero`

Runs a declared command in a bounded `sh -c` subprocess; **exit 0 → pass,
non-zero → block, timeout → block.** See ADR-2008 for the full sandbox
contract.

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `kind` | string | yes | — | Must be `"command-exit-zero"` |
| `command` | string | yes | — | The shell command. Non-empty, ≤ 4096 chars |
| `timeout` | number | no | `30` | Positive finite number, seconds |

**Phase environment values.** Three environment variables come from the gate
context; all other variables stay for `sh` to interpret. GSD pastes no value into
the command text: `sh` expands `"${GSD_PHASE_DIR}"` to the exact value, even when
it holds shell syntax. The evaluator throws (`unevaluable`) unless every use is
provably in plain double quotes, outside any text that a command runs as code.

It refuses a variable that is unquoted, single-quoted (except as below), escaped
by a backslash or written `$$GSD_PHASE_DIR`. It also refuses a variable after
`$(`, a backtick, `<<`, `$'`, a quote inside `${...}` or a `#` that starts a word.

**Commands that run text.** The check refuses a double-quoted variable in text that a
command runs as code: the value would run as shell, so a phase directory named
`x$(touch PWNED)` would create `PWNED`. A command runs text when one of its words
names a runner, whatever stands before it (`timeout 5 eval`, `env A=1 sh -c`). An
argument that spells a runner word (`grep -q trap "${GSD_PHASE_DIR}"`) counts too.
The runners and the text each one runs:

- `eval` and `trap`: every word after it.
- A shell (`sh`, `bash`, `dash`, `ksh`, `mksh`, `zsh`, `ash`, `csh`, `tcsh`, `fish`,
  `rbash`), an interpreter (`python3`, `node`, `nodejs`, `perl`, `ruby`, `php`,
  `Rscript`, `R`, `julia`, `lua`, `pwsh`, `deno`, `bun`) or a command runner (`su`,
  `runuser`, `script`, `flock`): the code word, the first word after the options once
  a code option stands before it. The code option is `-c` for a shell. For the others
  it is `-c`, `-C`, `-e`, `-E`, `-r`, `-p`, a group of letters with one of them (`-ne`), `--eval`,
  `--print`, `--command`, `-Command` or `deno eval`. A script path or an argument after the code is read as
  data: `python3 check.py "${GSD_PHASE_DIR}"` and `sh -c 'test -d "$1"' sh "${GSD_PHASE_DIR}"` pass.
- `watch`, `parallel`, `awk`, `gawk`, `mawk` and `ssh`: every word after it.
- `let`, `unset`, `[[` and `test -v` (or `[ -v`): every word after it. Bash reads such a
  word as arithmetic or as a name with a subscript, and `a[$(cmd)]` runs there. The `((` of
  `(( ... ))` is refused like `$(`. Use `[ "${GSD_PHASE_NUMBER}" = 1 ]` for a comparison.

A shell or an interpreter that reads its text from input is a runner too. The value that
`echo "${GSD_PHASE_DIR}" | sh` or `source <(echo "${GSD_PHASE_DIR}")` feeds it runs as
code, so any variable in that command line is refused. A shell or interpreter with a script
word or a code option (`sh script.sh`, `sh -c x`) reads no input as text.

A command that runs `xargs` without a delimiter option is refused for any variable,
because `xargs` splits and unquotes what it reads. The delimiter options are `-0`,
`-d`, `--null` and `--delimiter`; a short group such as `-0r` or `-r0` counts.

A single-quoted variable is accepted as the script word of a shell `-c` (also under
`xargs` and `find -exec`) or the argument of `eval` or `trap`: the inner shell reads
it from the environment, so the value never becomes script text. In the text of any
other runner a single-quoted variable is refused. The check reads that text on its own, so the
same rules apply inside it (`sh -c 'test -d $GSD_PHASE_DIR'` splits the value and
is refused).

The check is conservative, so it also refuses some correct commands. Assign the
variable first, in plain double quotes, then use the shell variable where the
refused construct needs it. Every later use of the copy is double-quoted too:
`d="${GSD_PHASE_DIR}"; ... $d` splits the value again. Each row below is tested:

| Refused | Accepted |
|---|---|
| `test -z "$(ls -A "${GSD_PHASE_DIR}")"` | `d="${GSD_PHASE_DIR}"; test -z "$(ls -A "$d")"` |
| `for id in $GSD_PHASE_REQ_IDS; do ...; done` | `ids="${GSD_PHASE_REQ_IDS}"; for id in $ids; do ...; done` |
| `sh -c 'test -d $GSD_PHASE_DIR'` | `sh -c 'test -d "$GSD_PHASE_DIR"'` |
| `sh -c "test -d ${GSD_PHASE_DIR}"` | `sh -c 'test -d "$1"' sh "${GSD_PHASE_DIR}"` |
| `eval "test -d \"${GSD_PHASE_DIR}\""` | `d="${GSD_PHASE_DIR}"; eval 'test -d "$d"'` |
| `trap "rm ${GSD_PHASE_DIR}" EXIT` | `d="${GSD_PHASE_DIR}"; trap 'rm "$d"' EXIT` |
| `echo "${GSD_PHASE_DIR}" \| xargs ls` | `printf '%s\0' "${GSD_PHASE_DIR}" \| xargs -0 ls` |
| a comment line before the variable | `test -d "${GSD_PHASE_DIR}" # note` |

**Breaking change (#5482).** The names `PHASE_NUMBER`, `PHASE_DIR` and `PHASE_REQ_IDS`
(written `${PHASE_DIR}`) are no longer set. The evaluator refuses a
command that uses one, in any quoting form, and the message names the replacement.
Migration: `test -n '${PHASE_NUMBER}'` becomes `test -n "${GSD_PHASE_NUMBER}"`.

| Environment variable | Source | Workflow flag |
|---|---|---|
| `GSD_PHASE_NUMBER` | the active phase number | `--phase-number` |
| `GSD_PHASE_DIR` | the active phase directory | `--phase-dir` |
| `GSD_PHASE_REQ_IDS` | the phase's requirement ids | `--phase-req-ids` |

An unset value is the empty string.

**`--phase-dir` is confined to the project.** The value is validated to resolve
inside the project root before any predicate is evaluated; one that escapes is
rejected as a usage error rather than evaluated. This applies to both kinds —
`artifact-frontmatter-equals` resolves its artifact under that directory, and
`command-exit-zero` passes it as `${GSD_PHASE_DIR}` — so an unconfined value
would let a **blocking** gate return `block: false` on evidence from a directory
the caller chose (#4354). An absolute path inside the project is still accepted;
absolute is not a synonym for escaping. The `GSD_PHASE_DIR` value is always the
**resolved absolute path**, even when `--phase-dir` was given as a relative
value — a command relying on `${GSD_PHASE_DIR}` staying relative must not assume
that.

**Sandbox.** cwd = project root; env = inherited from the GSD process plus `GSD_PHASE_NUMBER`, `GSD_PHASE_DIR` and `GSD_PHASE_REQ_IDS`; killed
(SIGTERM) on timeout. The command runs as the user, on the user's machine —
there is no sandbox boundary vs. the user's own shell. See ADR-2008 "Trust
model".

**Result mapping.**

| Command outcome | `block` | `message` |
|---|---|---|
| exit 0 | `false` | `command exited 0` |
| exit N (non-zero) | `true` | `command exited N: <stderr/stdout tail>` (whole message, prefix included, ≤2000 chars) |
| timeout (SIGTERM) | `true` | `command timed out after <s>s: <stderr tail>` (empty or whitespace-only stderr: the command's head) |
| `sh` missing (ENOENT, exit 127) | `true` | `command exited 127: sh: not found` |

**Validation errors (throw → check-command failure → Step-1 / `onError`).**

- Missing, non-string, empty, or whitespace-only `command`.
- `command` longer than 4096 chars.
- `timeout` present but not a positive finite number.
- A phase variable that is not provably in plain double quotes (see "Phase environment values" above).
- A pre-#5482 name (`PHASE_NUMBER`, `PHASE_DIR`, `PHASE_REQ_IDS`) in the braced form (`${PHASE_DIR}`), in any quoting. A bare `$PHASE_DIR` is the gate's own shell variable.
- Unknown `kind`.

### `artifact-frontmatter-equals`

Reads a Markdown file with YAML frontmatter from the current phase directory (or falls back to the project root for project-level artifacts) and compares a field's value to the declared expectation. The value is matched using loosely typed string comparison or exact matching, where numeric expectations will safely match stringified numeric frontmatter values.

`artifact` matches `<name>`, `.planning/<name>`, and every `*-<name>` in the directory. Exactly one match is read (a symlink that resolves to the same file counts once); more than one fails closed (`block: true`) naming every candidate, never the first the OS listed (#5313).

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `kind` | string | yes | — | Must be `"artifact-frontmatter-equals"` |
| `artifact` | string | yes | — | Suffix or exact filename (e.g. `WINDOWS.md`) |
| `field` | string | yes | — | Frontmatter key to read |
| `equals` | any | yes | — | Expected value (compared with string coercion) |

**Result mapping.**

| Command outcome | `block` | `message` |
|---|---|---|
| Value matches `equals` | `false` | `Frontmatter field "<field>" matches expected value (<expected>)` |
| Value mismatch | `true` | `Frontmatter field "<field>" in <artifact> is <actual>, expected <expected>` |
| Artifact file not found | `true` | `Artifact matching <artifact> not found in <targetDir>` |
| More than one file matches | `true` | `Multiple artifacts match <artifact> in <targetDir>: <names sorted by path>; remove or rename all but one` (`details.ambiguous`, `details.candidates`) |

**Validation errors (throw → check-command failure → Step-1 / `onError`).**

- Missing or empty `artifact` string.
- Missing or empty `field` string.
- Missing `equals` value.
- File read or YAML parsing failure (I/O errors).
- Phase directory exists but cannot be listed (also when the artifact sits directly in it).

## Extensibility

The evaluator dispatches through a `KIND_TABLE`. Adding a new built-in kind is
a one-line registration in `gate-predicate-evaluator.cts` — no workflow changes
required, since the workflow dispatches any `check.predicate` to the same
`gsd_run check predicate` subcommand.

## Related

- [ADR-2008](../adr/2008-command-exit-zero-gate.md) — full decision record.
- [How-to: add a command-exit-zero gate](../how-to/command-exit-zero-gate.md).
- ADR-0894 — capability declaration format.
- `src/gate-predicate-evaluator.cts`, `src/check-command-router.cts`.
