# Execute:pre Capability Dispatch (execute:pre)

The whole execute:pre dispatch, extracted from the host's `discover_and_group_plans` step (#5848; the host file carries a frozen pre-phase-6 byte ceiling, #1168, so dispatch lives here). The host reaches this step once, after plan discovery and before STATE.md records the phase start. For gates it mirrors `wave-post-gate-hooks.md`. The difference is what a block stops: here it stops the whole phase before any plan is dispatched and before STATE.md records the phase start.

From the caller: `PHASE_NUMBER`, `PHASE_DIR`, `PHASE_REQ_IDS`. Write their values into each block that reads them, each single-quoted (`'` as `'\''`); when the IDs are null, set `PHASE_REQ_IDS=''`.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
EXECUTE_PRE_HOOKS_JSON=$(gsd_run loop render-hooks execute:pre ${GSD_WS:+--ws=${GSD_WS##* }} --raw) || exit
```

Read `activeHooks` in-context. When it is empty, return to the host step silently.

**Contribution dispatch:** inject every `kind == "contribution"` fragment per @~/.claude/gsd-core/references/loop-hook-dispatch.md (skip when none).

**Step dispatch:** dispatch every `kind == "step"` hook per @~/.claude/gsd-core/references/loop-hook-dispatch.md. A step never blocks. ⚠ Validate `ref.command` in-context before any shell use.

## Gate evaluation

⚠ **Validate `check` before shell use** (third-party manifest input; wherever `${hook.check.query}` appears, write the dot-normalized query, each `.` as `-`, and validate and pass that same value) — `gsd-core/references/loop-hook-dispatch.md` § `gate`.

**For each active entry where `kind == "gate"`** (process in array order), run the gate check — a `predicate` gate uses the check CLI's `predicate` form with the predicate JSON, phase directory and phase number (shown in the second block below):

When `check.query` is set (a named-query gate):

```bash
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: the gate did not run" >&2; exit 1; }
GATE_RESULT=$(gsd_run check "${hook.check.query}" "${PHASE_NUMBER}" --raw) && CHECK_EXIT=0 || CHECK_EXIT=$?
```

When `check.predicate` is set (a predicate gate), pass every phase value this step holds (`phase_dir`, `phase_number` and `phase_req_ids` from the init bundle):

```bash
: "${GSD_WS?}"
IFS= read -rd '' PREDICATE_JSON <<'GSD_PREDICATE_END' || true
<hook.check.predicate as compact one-line JSON>
GSD_PREDICATE_END
PREDICATE_JSON=${PREDICATE_JSON%$'\n'}
command -v gsd_exec >/dev/null 2>&1 || { echo "ERROR: gsd_exec is not defined here: the gate did not run" >&2; exit 1; }
GATE_RESULT=$(gsd_exec check predicate --predicate "$PREDICATE_JSON" --phase-dir "${PHASE_DIR}" --phase-number "${PHASE_NUMBER}" --phase-req-ids "${PHASE_REQ_IDS}" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) && CHECK_EXIT=0 || CHECK_EXIT=$?
```

**A gate block that prints `is not defined here` halts the phase, also with `onError: skip`.**

**Step 1 — did the CHECK COMMAND itself succeed?**

If the check command failed (non-zero `CHECK_EXIT`, empty output, or unparseable JSON):
- `onError == "halt"` → treat as a fatal error: HALT the phase, do NOT dispatch any plan and do NOT run `state.begin-phase`, and surface: `⚠ Gate check command failed ({hook.capId}): command error. Resolve before continuing.`
- `onError == "skip"` → log a warning and continue to the next hook. Do NOT read `GATE_RESULT.block`.

**Step 2 — read `GATE_RESULT.block` (boolean).** This step is only reached when the command succeeded.

- **Blocking gate (`hook.blocking == true`) AND `GATE_RESULT.block == true`:** HALT — do NOT dispatch any plan, do NOT run `state.begin-phase`, leave STATE.md unchanged, and present:

  ```
  ⚠ Phase {PHASE_NUMBER} execution blocked by capability gate ({hook.capId}): {GATE_RESULT.message}
  Resolve before re-running /gsd:execute-phase.
  ```

  This halt is **not** bypassed by `onError` — `onError` only covers command errors (step 1 above), not the gate's block decision.

- **Non-blocking gate (`hook.blocking == false`):** never halts. If `GATE_RESULT.block` is `true` (or non-empty `message`), print `⚠ {hook.capId} advisory (phase {PHASE_NUMBER}): {GATE_RESULT.message}` and continue. If block `false` and no `message`: continue silently.

- **Blocking gate (`hook.blocking == true`) AND `GATE_RESULT.block == false`:** continue silently.

**When all active gates are processed without a blocking halt:** continue to the STATE.md phase-start update in the host step.
