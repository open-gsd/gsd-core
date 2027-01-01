# ADR-2008: Generic gate-predicate evaluator

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-07-04 |
| **Issue** | [#2008 — No generic evaluator for third-party capability gates](https://github.com/open-gsd/gsd-core/issues/2008) |
| **Supersedes** | — |
| **Amends** | ADR-0894 (capability declaration format — `check.predicate` evaluation path) |

## Context

Capability gates are declared in `capability.json` under `gates[].check`. The
registry validator (`capability-validator.cjs:validateGate`) recognises three
mutually-exclusive `check` shapes — `query`, `predicate`, and `agentVerdict` —
and the loop-resolver (`loop-resolver.cts:renderLoopHooks`) renders all active
gates to the workflow gate-dispatch sites.

Prior to this ADR, only `check.query` was **enforced**: every workflow
gate-dispatch site ran `gsd_run check ${hook.check.query}`, which routes through
the fixed if-chain in `check-command-router.cts:routeCheckCommand`. A
`check.predicate` (e.g. the `security` capability's
`artifact-frontmatter-equals` declaration) was **declaration-only** — rendered
for display, never evaluated. The security capability's `threats_open == 0`
enforcement worked only because `ship.md` hard-codes a `capId == "security"`
prose branch that reads `SECURITY.md` frontmatter directly. There was no
extension path for a third-party capability's gate to actually fire.

Issue #2008 asked for a generic, data-driven gate-evaluation path. Two candidate
directions were proposed:

1. A generic `check.predicate` evaluator covering `artifact-frontmatter-equals`
   and future kinds.
2. A documented, sandboxed **`command-exit-zero`** gate kind — "run `<cmd>`,
   block on non-zero exit" — matching the git-hook / CI-runner enforcement
   shape.

The maintainer chose **Option 2** (issue comment, 2026-07-04).

## Decision

Add a **generic gate-predicate evaluation path** with two built-in kinds,
`command-exit-zero` and `artifact-frontmatter-equals`, scoped as follows.

### Declaration shape

A capability declares a `command-exit-zero` gate under the existing
`check.predicate` block (already a first-class, validator-accepted shape):

```json
"gates": [
  {
    "point": "ship:pre",
    "check": {
      "predicate": {
        "kind": "command-exit-zero",
        "command": "node scripts/check.sh \"${PHASE_DIR}\"",
        "timeout": 30
      }
    },
    "when": "my_cap.enabled",
    "blocking": true,
    "onError": "halt"
  }
]
```

`predicate.command` is required (non-empty string, ≤ 4096 chars).
`predicate.timeout` is optional (positive finite number, seconds; default 30).

### Sandbox contract (the security core of this ADR)

| Axis | Value | Rationale |
|---|---|---|
| Interpreter | `sh -c` (via `shell-command-projection.execTool`) | Cross-platform with the runtime's existing bash dependency; one string, no argv array to author |
| cwd | Project root (the runtime `cwd`) | Matches the user's working context; the same root existing `check.query` gates operate from |
| Environment | Inherit process env | The command runs as the user, on the user's machine, in the project they are working on — no sandbox boundary is crossed vs. the user's own shell. Override via the command itself (`env VAR=x ...`) |
| Timeout | Default 30s; overridable per-gate | Bounded execution is non-negotiable; an unbounded gate could hang the loop forever |
| Interpolation | `${PHASE_NUMBER}`, `${PHASE_DIR}`, `${PHASE_REQ_IDS}` substituted from gate context; undefined → `''`; all other `${X}` left untouched for `sh` to interpret | Parity with the context existing `check.query` gates already receive |
| Result mapping | exit 0 → `block:false`; non-zero → `block:true`; timeout (SIGTERM) → `block:true` (`timed_out`); `sh` missing (ENOENT, exit 127) → `block:true` | Fail-closed: every non-zero outcome blocks. A blocking gate with `block:true` halts per the existing two-step gate contract |
| Output cap | stderr/stdout tail embedded in `message` trimmed to 2000 chars | Keeps the `GATE_RESULT` payload context-bounded |

### Evaluation path

- A new pure leaf module `src/gate-predicate-evaluator.cts` owns
  `evaluatePredicate(predicate, context, deps)`. It is fully deps-injected (the
  subprocess seam is `runBoundedShell`) — no fs, no child_process, no config —
  so it is trivially unit-testable without spawning. A `KIND_TABLE` dispatches
  by `predicate.kind`; adding a future kind is a one-line registration.
- `check-command-router.cts` gains a `predicate` subcommand
  (`gsd_run check predicate --predicate '<json>' [--phase-dir …] [--phase-number …]
  [--phase-req-ids …] --raw`). It parses flags, builds the production deps
  (wrapping `execTool`), calls `evaluatePredicate`, and emits the standard
  `{ block, message, details? }` envelope via `output()`.
- The three generic workflow gate-dispatch sites — `execute:wave:post`,
  `execute:post`, `plan:post` — now branch on the gate's `check` shape:
  `check.query` → existing `gsd_run check <query>` path; `check.predicate` →
  `gsd_run check predicate`. The two-step Step-1 (command-failure → `onError`)
  / Step-2 (`block` → halt) contract is **unchanged** — the predicate path
  emits the same envelope and the same check-command-failure semantics.

### Fail-closed mapping for malformed predicates

`evaluatePredicate` **throws** for a malformed predicate (missing/non-string
command, non-positive timeout, oversized command, unknown kind). The CLI
wrapper maps a throw to `error()` (non-zero exit), which the workflow treats as
a **Step-1 command failure** — routed per the gate's `onError` (`halt` or
`skip`). This deliberately does **not** conflate an evaluator bug with a
legitimate gate-block decision: a recognised predicate returns
`{ block, … }`; an unrecognised one fails the check command.

## Trust model

Capabilities are opt-in installs (like npm packages): installing one already
trusts it to ship skills, agents, and hooks that run arbitrary code.
`command-exit-zero` is therefore **not a new trust boundary** — it is another
code-execution path for already-trusted capabilities. Security does not rely on
secrecy (Kerckhoffs): the command is declared in plain JSON, and safety comes
from bounded timeout + fail-closed mapping + the opt-in install, not from
hiding the mechanism.

## Consequences

- **Positive:** Third-party capability gates now actually fire. The path is
  generic; future predicate kinds (e.g. a revival of `artifact-frontmatter-equals`
  to retire the hard-coded `ship.md` security branch) register in `KIND_TABLE`
  without further workflow changes.
- **Positive:** The evaluator is a pure leaf with injected I/O, matching the
  ADR-857 module decomposition and the repo's test conventions.
- **Negative / documented limitation:** A command that backgrounds a child
  (`sleep 100 &`) can outlive the timeout kill of its direct `sh` parent —
  `execTool` kills the direct child on SIGTERM, not the whole process group.
  This is the same property the existing `check.query` gates have (they too can
  spawn long-running subprocesses). Full process-group kill is a future
  hardening, out of scope here; the threat is a malicious capability, which is
  already trusted.
- **Negative:** `sh` must be present. On Windows without a POSIX shell
  (git-bash / WSL), `command-exit-zero` gates fail-closed with exit 127. This
  matches the runtime's existing bash dependency for workflows.

## Out of scope

- Retiring the hard-coded `security` branch in `ship.md`.
- `check.agentVerdict` evaluation (advisory, `blocking:false`-forced, separate
  concern).
- Process-group kill on timeout.

## References

- Issue: [#2008](https://github.com/open-gsd/gsd-core/issues/2008)
- Parent bundle: #2004
- ADR-0894 (capability declaration format)
- ADR-0857 (capability system / module decomposition)
- `src/gate-predicate-evaluator.cts`, `src/check-command-router.cts`
- Diátaxis docs: `docs/reference/gate-predicates.md`, `docs/how-to/command-exit-zero-gate.md`

## Amendment — 2026-10-14: Phase context is environment data

Issue [#5318](https://github.com/open-gsd/gsd-core/issues/5318) intentionally
revisits the original **Interpolation** and **Environment** rows above. Textual
substitution turned filesystem and CLI data into shell code: a phase directory
containing `$(...)` or backticks executed substitutions even inside double
quotes, while an apostrophe broke a single-quoted placeholder. The original
Decision and examples remain the historical record; this amendment governs the
current command contract.

GSD performs **no textual substitution** in `command-exit-zero` command text.
The evaluator passes three environment entries to `runBoundedShell`; the
production binding forwards them to `shell-command-projection.execTool`, which
merges them over the inherited process environment:

| Environment variable | Gate context | Absent value |
|---|---|---|
| `GSD_GATE_PHASE_NUMBER` | `phaseNumber` / `--phase-number` | `''` |
| `GSD_GATE_PHASE_DIR` | `phaseDir` / `--phase-dir`, resolved absolute path | `''` |
| `GSD_GATE_PHASE_REQ_IDS` | `phaseReqIds` / `--phase-req-ids` | `''` |

The `GSD_GATE_` namespace distinguishes supplied gate context from ordinary
user shell variables. Every invocation overrides all three entries, including
absent values, so inherited values cannot override context or supply a stale
phase. Unrelated environment entries remain inherited. The names are
**environment-variable names, not GSD command placeholders**; only the shell
performs its ordinary expansion. Capability authors pass them as quoted data:

```json
{
  "kind": "command-exit-zero",
  "command": "node checks/pre-ship.js \"$GSD_GATE_PHASE_DIR\" \"$GSD_GATE_PHASE_NUMBER\" \"$GSD_GATE_PHASE_REQ_IDS\"",
  "timeout": 30
}
```

For each reserved name (`PHASE_NUMBER`, `PHASE_DIR`, `PHASE_REQ_IDS`), the guard rejects bare `$NAME`, braced `${NAME}`, other braced parameter expansions, length `${#NAME}` and indirect `${!NAME}` spellings, including quoted and manifest-owned references.

The guard checks literal spellings; it does not parse arithmetic expansions such as `$((PHASE_NUMBER + 1))` or join shell backslash-newline continuations. Migrate those references to the corresponding `GSD_GATE_PHASE_*` variables too: otherwise they can read inherited or manifest-defined reserved values instead of the injected phase context.

The capability-authored command remains trusted `sh -c` code under the original
opt-in install trust model. This amendment protects **phase context data**; it
does not sandbox capabilities or restrict commands they deliberately author.
Project-root cwd, command-length validation, bounded timeouts, output limits,
result mapping, and the #4354 project confinement of `--phase-dir` are unchanged.
`timedOut` is taken from the Shell Command Projection Module's `ETIMEDOUT`
classification; a self-delivered SIGTERM blocks as a non-zero command result
without claiming a timeout. `artifact-frontmatter-equals` is unchanged.

The current authoring contract is documented in
`docs/reference/gate-predicates.md` and
`docs/how-to/command-exit-zero-gate.md`. The evaluator no longer exports its
retired `interpolate` helper or `INTERPOLATION_VAR_NAMES` list.

## Amendment (2026-11-06): the evaluator keeps the output tail inside the cap (#5593)

Recorded as a dated section because ADRs here are append-only. The Output cap row above reads as superseded on this one point.

The 2000-character cap on the whole `message`, prefix included, is unchanged. What changed is the end that survives: the evaluator now keeps the tail of stderr or stdout. On a timeout with empty or whitespace-only stderr it keeps the head of the command, so the program name survives. Whitespace-only stderr counts as empty, so a non-zero exit then shows stdout.

## Amendment (2026-11-18): the evaluator refuses an unprovable placeholder position (#5482)

The amendment of 2026-10-14 passes the phase values as environment data, so a value never becomes command text. A value can still run as code where the shell reads it as code: `PS4="$GSD_GATE_PHASE_DIR"; set -x`, `sh -c "test -d $GSD_GATE_PHASE_DIR"`, `eval` and `trap` all re-parse it.

The evaluator throws (`unevaluable`) unless every `GSD_GATE_PHASE_*` variable is provably in plain double quotes, in an allowed position. It also throws for a used phase variable whose value starts with `-`, because the command would read it as an option.

The check reads no quote and no escape. It cuts each `"$GSD_GATE_PHASE_DIR"` out of the text. A path may stand beside the variable inside its quotes. The check judges what remains by one list of bytes. The list holds letters, digits, blanks, newlines, `_ . / : = , + @ % ~ ! [ ] -`, `;`, `&`, `||`, `<` and `>`. Any other byte refuses the whole text. Examples are a backslash, a quote, a backtick, `$`, a parenthesis, a brace, a lone `|`, `<<` or `&>`. Four Major bypasses in one round (`'..'"| sh"`, `\>&`, `\||`, `$0`) came from reading quotes and escapes by hand, so none is read.

A variable name alone counts as a use, because `$((NAME))` reads the value by name and bash runs code from it. `<` and `>` must start their word. `>&` and `<&` take only digits or `-`, because `eval>f` and `>& f` split where the byte list does not.

A text with a variable is refused when it holds `[[`, `let`, `declare`, `typeset`, `local` or `printf -v`. It is also refused when it holds `alias` or `hash`, which make a command name run another program. The same applies to a subscript (`a[d]`) and to the name of a bash integer variable. Those names are `BASHPID`, `EPOCHSECONDS`, `HISTCMD`, `LINENO`, `MAILCHECK`, `OPTIND`, `RANDOM`, `SECONDS` and `SRANDOM`. Bash reads a name there as arithmetic, and `_` and `PWD` hold the value without an assignment. So is a text that assigns a phase variable and also assigns an uppercase or underscore name (`PS4=x`).

The check accepts a double-quoted variable only in an allowed position. This is an allow rule and not a list of refused commands, because a refuse list missed `node -r mod -e` and `ruby -C dir -e`. [gate-predicates](../reference/gate-predicates.md) ("Allowed positions") names the allowed set once. This follows the maintainer reviews of 2026-11-08 and 2026-11-18. The first says "Throw unless every non-inert placeholder is provably in the double-quote state". The second says to refuse "a gate that passes a placeholder inside the argument of a re-parsing consumer". The check also refuses some commands that are correct. The fix is to move the refused part into a script and pass the variable as its argument (`sh check.sh "$GSD_GATE_PHASE_DIR"`):

- `sh check.sh "$GSD_GATE_PHASE_REQ_IDS"` replaces `for id in $GSD_GATE_PHASE_REQ_IDS; do ...; done`. The script splits the value as its author wants.
- `sh check.sh "$GSD_GATE_PHASE_DIR"` replaces `sh -c "test -d $GSD_GATE_PHASE_DIR"`, `eval "test -d \"$GSD_GATE_PHASE_DIR\""` and `trap "rm $GSD_GATE_PHASE_DIR" EXIT`. The value is an argument, which the script reads as data.
- `ls "$GSD_GATE_PHASE_DIR"` replaces `echo "$GSD_GATE_PHASE_DIR" | xargs ls`.

## Amendment (2026-11-18): the milestone engine backstop (#5482)

A fifth dispatch site joins the three generic workflow sites listed under Evaluation path and the generic `ship:pre` site (#3559). It is the engine backstop in `milestone complete` (`milestone.cts:findBlockingShipGates`). It re-runs blocking `ship:pre` predicate gates per milestone phase when the phases are readable. It skips the `security` and `broken-windows` gates, which `ship.md` enforces. When the phases cannot be read or no phase directory exists, only an `onError: halt` gate refuses (one block, phase `*`) and the others warn. A gate run that the 300 s budget cuts short is unevaluable, so its `onError` decides.

### A capability that fails to load does not refuse the close

The close keeps the fail-open rule of [ADR-1244](1244-capability-ecosystem.md) D2 and issue 2009. A skipped gate is not enforced. The engine warns `capability_load_failed` once for each skipped `ship:pre` gate. The warning names the capability, the load error, the point and the remedy `gsd capability remove <id>`. A gate of a copy whose id also loaded is not skipped and gets no warning.

## Amendment (2026-12-29): the command that runs a predicate

Since [ADR-7874](7874-workflow-run-context.md) D7 point 5, `check predicate` runs through `gsd_exec`, not through `gsd_run`. Where this record says `gsd_run check predicate`, run `gsd_exec check predicate`. `gsd_run` refuses the verb.

## Amendment (2026-12-30): a gate command needs consent (#7971)

The install names each gate command and needs consent for it. The consent text
shows the loop point, the `when` key, the full command, `blocking`, `onError`,
the timeout and each other declared field. An update that adds or changes a gate
command needs consent again. In a project, a version without an executable
surface asks nothing.
