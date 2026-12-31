# Plan:Pre Generic Step and Gate Dispatch (#5982)

From the caller: `PHASE`. Write it into each block that reads it.

Implements @~/.claude/gsd-core/references/loop-hook-dispatch.md for `plan:pre`. Read `activeHooks` from `PLAN_PRE_HOOKS_JSON` in-context. This runs in **manual and auto-chain mode alike**, before the planner is spawned — a resolved hook is dispatched, never silently dropped.

**Dedicated sections.** These `capId`s own a `plan:pre` step or gate that a named section of `plan-phase.md` already runs with its own mode-specific behavior. Skip their `step` and `gate` entries here so none runs twice; dispatch **every other** active `step` and `gate`, first-party or third-party, in array order. (Contributions are injected at §5.55 and §8, not here.)

| capId | Section | What that section owns |
|---|---|---|
| `research` | §5 | the research step, behind §5's research decision |
| `drift` | §4.6 | the context-drift gate (§4.6) and the codebase-drift gate (§5.65), both non-blocking |
| `ui` | §5.6 | the `ui-phase` step and the `ui.plan-gate` gate (Branches 2–6) |
| `ai-integration` | §5.6 | the AI-integration step (pipeline: skill; manual: recommendation) |
| `pattern-mapper` | §7.8 | the pattern-mapper agent step, which needs `RESEARCH_PATH` |
| `intel` | §7.9 | the `intel api-surface` command step, which sets `API_SURFACE_PATH` |

If no active `step` or `gate` remains after that, `PLAN_PRE_PRODUCTS` stays empty; return to §5.6. Otherwise make sure the phase values the dispatch lines carry are set — §1 already parsed them from `INIT`, so each is only filled when empty:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: this block did not run" >&2; exit 1; }
PHASE_NUMBER="${PHASE_NUMBER:-$(gsd_run query init.plan-phase ${GSD_WS:+--ws=${GSD_WS##* }} "$PHASE" --skip-prior-verify-commands --pick phase_number 2>/dev/null)}"
PHASE_DIR="${PHASE_DIR:-$(gsd_run query init.plan-phase ${GSD_WS:+--ws=${GSD_WS##* }} "$PHASE" --skip-prior-verify-commands --pick phase_dir 2>/dev/null)}"
PHASE_DIR="${PHASE_DIR:-$(gsd_run query init.plan-phase ${GSD_WS:+--ws=${GSD_WS##* }} "$PHASE" --skip-prior-verify-commands --pick expected_phase_dir 2>/dev/null)}"
PHASE_REQ_IDS="${PHASE_REQ_IDS:-$(gsd_run query init.plan-phase ${GSD_WS:+--ws=${GSD_WS##* }} "$PHASE" --skip-prior-verify-commands --pick phase_req_ids 2>/dev/null)}"
PHASE_REQ_IDS="${PHASE_REQ_IDS:-TBD}"
AUTO_CHAIN=$(gsd_run query check auto-mode --pick auto_chain_active ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null)
AUTO_CHAIN="${AUTO_CHAIN:-false}"
echo "PHASE_DIR=${PHASE_DIR}"
```

## Steps

For each remaining active entry where `kind == "step"` (exactly one of `ref.skill`, `ref.agent`, `ref.command` is set):

- **`ref.skill`** → `Skill(skill="gsd-${ref.skill}", args="${PHASE} ${GSD_WS}")`, appending `--auto` to `args` only when `AUTO_CHAIN` is `true`. Prepend `gsd-` to `ref.skill`.
- **`ref.agent`** → print `◆ Spawning ${ref.agent}... (runs in a subagent — no output until it returns; expected, not a freeze)`, then `Agent(prompt=filled_hook_fragment, subagent_type=ref.agent, model="{researcher_model}")` with the hook's `fragment.inline` as the prompt body, phase fields filled. Omit `model=` when `researcher_model` is `"inherit"` or empty (#2517).
- **`ref.command`** → validate it IN-CONTEXT before any shell use: the value must match `^[a-z][a-z0-9-]*( [a-z][a-z0-9-]*)*$`. Check it yourself — never by pasting it into a shell command to be tested there. A value that fails is a malformed manifest: record a warning naming the `capId`, skip it, continue. Only a value that passed is run:

  Wherever the snippet shows `$ARGUMENTS`, write the parent command's original argument string there (#4772).

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
IFS= read -rd '' PHASE_NUMBER <<'GSD_PHASE_END' || true
{phase_number}
GSD_PHASE_END
PHASE_NUMBER=${PHASE_NUMBER%$'\n'}
# shellcheck disable=SC2086 # the validated command is a family and subcommand: splitting it into two words is intended
gsd_run ${ref.command} --phase "${PHASE_NUMBER}" --raw ${GSD_WS:+--ws=${GSD_WS##* }}
```

Wait for each result before the next hook. A step is advisory: on error record a warning naming the `capId` and continue, unless `onError == "halt"` — then surface the error and stop the plan-phase workflow.

## Gates

For each remaining active entry where `kind == "gate"`, in array order. ⚠ **Validate `check` before shell use** (third-party manifest input, see `loop-hook-dispatch.md` § `gate`). Replace every `.` in `check.query` with `-`. Check that normalized value against `^[a-z][a-z0-9]*(-[a-z0-9]+)*( [a-z][a-z0-9]*(-[a-z0-9]+)*)*$` in-context. Then write the dot-normalized query wherever `${hook.check.query}` appears below. Serialize `check.predicate` to compact one-line JSON. Pass it as a **single argv element** through the quoted heredoc below. Never re-quote it into a shell string, where an apostrophe would close the literal. A malformed check is routed per `onError` in step 1, never run. `{phase_req_ids}` is the init JSON value (`TBD` when empty).

```bash
# named-query gate (the validated query may be several words; splitting it is intended):
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
IFS= read -rd '' PHASE_DIR <<'GSD_PHASE_DIR_END' || true
<PHASE_DIR from the phase-value block above>
GSD_PHASE_DIR_END
PHASE_DIR=${PHASE_DIR%$'\n'}
IFS= read -rd '' PHASE_REQ_IDS <<'GSD_REQ_IDS_END' || true
{phase_req_ids}
GSD_REQ_IDS_END
PHASE_REQ_IDS=${PHASE_REQ_IDS%$'\n'}
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: the gate did not run" >&2; exit 1; }
# shellcheck disable=SC2086
GATE_RESULT=$(gsd_run check ${hook.check.query} "${PHASE_DIR}" "${PHASE_REQ_IDS}" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) && CHECK_EXIT=0 || CHECK_EXIT=$?
```
OR, for a `predicate` gate (ADR-2008):
```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
IFS= read -rd '' PHASE_NUMBER <<'GSD_PHASE_END' || true
{phase_number}
GSD_PHASE_END
PHASE_NUMBER=${PHASE_NUMBER%$'\n'}
IFS= read -rd '' PHASE_DIR <<'GSD_PHASE_DIR_END' || true
<PHASE_DIR from the phase-value block above>
GSD_PHASE_DIR_END
PHASE_DIR=${PHASE_DIR%$'\n'}
IFS= read -rd '' PHASE_REQ_IDS <<'GSD_REQ_IDS_END' || true
{phase_req_ids}
GSD_REQ_IDS_END
PHASE_REQ_IDS=${PHASE_REQ_IDS%$'\n'}
IFS= read -rd '' PREDICATE_JSON <<'GSD_PREDICATE_END' || true
<hook.check.predicate as compact one-line JSON>
GSD_PREDICATE_END
PREDICATE_JSON=${PREDICATE_JSON%$'\n'}
command -v gsd_exec >/dev/null 2>&1 || { echo "ERROR: gsd_exec is not defined here: the gate did not run" >&2; exit 1; }
GATE_RESULT=$(gsd_exec check predicate --predicate "$PREDICATE_JSON" --phase-dir "${PHASE_DIR}" --phase-number "${PHASE_NUMBER}" --phase-req-ids "${PHASE_REQ_IDS}" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) && CHECK_EXIT=0 || CHECK_EXIT=$?
```

A gate carrying neither — including an `agentVerdict` check, which has no runner at `plan:pre` — cannot be evaluated here: record a warning naming the `capId` and treat it as a check-command failure in step 1, **never** as a silent pass.

**A gate block that prints `is not defined here` stops the workflow, also with `onError: skip`.**

**Step 1 — did the check command fail?** (malformed check, non-zero `CHECK_EXIT` including `69` UNAVAILABLE, empty output, or unparseable JSON — its `block` is not a verdict):
- `onError == "halt"` → surface `⚠ plan:pre gate check failed ({hook.capId})` with the error and stop the plan-phase workflow.
- otherwise → record a warning naming the `capId` and continue to the next gate.

**Step 2 — read `GATE_RESULT.block`:**
- `blocking == true` and `block == true` → output `⚠ Planning blocked by capability gate ({hook.capId}): {message}` (`check.message`, plus the result's own `message` when it has one) and **EXIT the plan-phase workflow. Do not spawn the planner.**
- `blocking == false` → advisory: surface the message when `block` is `true`, and continue.
- `block == false` → continue silently.

## Products for the planner (#5960)

A step dispatched above hands its declared `produces` files to the planner, so a capability's plan:pre output (for example MemPalace's `MEMORY-RECALL.md`) is read, and only when its step was active this run. Validate each `produces` entry IN-CONTEXT against `^[A-Za-z0-9][A-Za-z0-9._-]*$` (a bare file name: no `/`, no leading `.`); record a warning naming the `capId` and drop a name that fails. Then put the remaining names of the dispatched steps, space-separated, in place of the placeholder:

```bash
# Plan:pre products (#5960)
IFS= read -rd '' _PHASE_DIR_IN <<'GSD_PHASE_DIR_END' || true
<PHASE_DIR from the phase-value block above>
GSD_PHASE_DIR_END
PHASE_DIR="${PHASE_DIR:-${_PHASE_DIR_IN%$'\n'}}"
PLAN_PRE_PRODUCES='<validated produces names of the steps dispatched above, space-separated>'
[ -n "${PLAN_PRE_PRODUCES}" ] && [ -z "${PHASE_DIR}" ] && echo "WARNING: plan:pre products not collected — PHASE_DIR is empty" >&2
PLAN_PRE_PRODUCTS=""
# shellcheck disable=SC2046 # validated bare file names: splitting the substitution is intended
for _f in $(printf '%s' "$PLAN_PRE_PRODUCES"); do
  if [ -n "${PHASE_DIR}" ] && [ -f "${PHASE_DIR}/${_f}" ]; then PLAN_PRE_PRODUCTS="${PLAN_PRE_PRODUCTS:+${PLAN_PRE_PRODUCTS}, }${PHASE_DIR}/${_f}"; fi
done
echo "PLAN_PRE_PRODUCTS=${PLAN_PRE_PRODUCTS}"
```

`PLAN_PRE_PRODUCTS` is listed in the §8 planner `<required_reading>`; it stays empty when no dispatched step wrote its file. A dedicated-section capability's output (RESEARCH.md, PATTERNS.md, UI-SPEC.md, ...) reaches the planner through its own section, not this list. Shell variables do not survive between tool calls, so fill the `PHASE_DIR` value the phase-value block printed into the quoted heredoc as well.

When every remaining hook has been handled, return to §5.6.
