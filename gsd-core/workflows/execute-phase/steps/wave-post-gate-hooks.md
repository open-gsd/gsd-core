# Wave-Post Gate Hook Evaluation (execute:wave:post)

Detail for the `kind == "gate"` dispatch at the execute:wave:post hook point, extracted from the host step 5.7 (#3606 — the host file carries a frozen pre-phase-6 byte ceiling, #1168; evaluation detail lives here).

In the gate blocks below, write the run id for `{run}` and the phase number for `{phase_number}`.

⚠ **Validate `check` before shell use** (third-party manifest input; wherever `${hook.check.query}` appears, write the dot-normalized query, each `.` as `-`, and validate and pass that same value) — `gsd-core/references/loop-hook-dispatch.md` § `gate`.

**For each active entry where `kind == "gate"`** (process in array order), run the gate check. A `predicate` gate (ADR-2008 / #2008) uses the check CLI's `hook-gate` form (the second block below):

When `check.query` is set (a named-query gate). The query is a multi-word text (verb plus flags) that must split into
words, which the first lines arrange also for zsh. It is safe only because it is charset-validated first:

```bash
setopt SH_WORD_SPLIT 2>/dev/null || :
hook_check_query='{hook.check.query}'
PHASE_NUMBER='{phase_number}'
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: the gate did not run" >&2; exit 1; }
GATE_RESULT=$(gsd_run check ${hook_check_query} "${PHASE_NUMBER}" --raw --run {run}) && CHECK_EXIT=0 || CHECK_EXIT=$?
```

When `check.predicate` is set (a predicate gate), name the capability of the hook. The verb reads the predicate from the
capability registry and takes the phase values from the run. Validate `{hook.capId}` before shell use in the same way:

```bash
command -v gsd_exec >/dev/null 2>&1 || { echo "ERROR: gsd_exec is not defined here: the gate did not run" >&2; exit 1; }
GATE_RESULT=$(gsd_exec check hook-gate --point execute:wave:post --cap '{hook.capId}' --run {run}) && CHECK_EXIT=0 || CHECK_EXIT=$?
```

**A gate block that prints `is not defined here` stops wave completion, also with `onError: skip`.**

**Step 1 — did the CHECK COMMAND itself succeed?**

If the check command failed (non-zero `CHECK_EXIT`, empty output, or unparseable JSON):
- `onError == "halt"` → treat as a fatal error: stop wave completion, do NOT proceed to step 5.8, and surface: `⚠ Gate check command failed ({hook.capId}): command error. Resolve before continuing.`
- `onError == "skip"` → log a warning and continue to the next hook. Do NOT read `GATE_RESULT.block`.

**Step 2 — read `GATE_RESULT.block` (boolean).** This step is only reached when the command succeeded.

- **Blocking gate (`hook.blocking == true`) AND `GATE_RESULT.block == true`:** HALT — stop wave completion, do NOT proceed to step 5.8, and present:

  ```
  ⚠ Wave {N} blocked by capability gate ({hook.capId}): {GATE_RESULT.message}
  Resolve before continuing to next wave.
  ```

  This halt is **not** bypassed by `onError` — `onError` only covers command errors (step 1 above), not the gate's block decision.

- **Non-blocking gate (`hook.blocking == false`):** never halts. If `GATE_RESULT.block` is `true` (or non-empty `message`), print `⚠ {hook.capId} advisory (wave {N}): {GATE_RESULT.message}`, then:
  - If `GATE_RESULT.spawn_mapper == true` OR `GATE_RESULT.directive == "auto-remap"`: spawn `gsd-codebase-mapper` per `execute-phase/steps/codebase-drift-gate.md`; pass `--paths {GATE_RESULT.affected_paths}`. Continue regardless (wave NOT failed by remap failure).
  - Otherwise: continue after advisory.
  - If block `false` and no `message`: continue silently.

- **Blocking gate (`hook.blocking == true`) AND `GATE_RESULT.block == false`:** continue silently.

**When all active gates are processed without a blocking halt:** continue to step 5.8.
