# plan:post gate dispatch (plan-phase step 13e)

This file is Read, not textually substituted: wherever a snippet below shows `$ARGUMENTS`, write the parent command's original argument string there (#4772). `{phase_dir}` is the phase directory in use: init's `phase_dir`, or `expected_phase_dir` when step 2 created it. `{phase_req_ids}` is the init JSON value (`TBD` for empty requirement ids).

⚠ **Validate `check` before shell use** (third-party manifest input; wherever `${hook.check.query}` appears, write the dot-normalized query, each `.` as `-`, and validate and pass that same value) — `loop-hook-dispatch.md` § `gate`. Serialize `check.predicate` to compact one-line JSON and pass it through the quoted heredoc below, never re-quoted into a shell string.

**For each active `gate` entry** (in array order). **Dispatch by check shape** (the registry validates exactly one of `query`/`predicate`/`agentVerdict`):

```bash
# named-query gate (the validated query may be several words; splitting it is intended):
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
IFS= read -rd '' PHASE_DIR <<'GSD_PHASE_DIR_END' || true
{phase_dir}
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
OR, for a generic `predicate` gate (ADR-2008 / #2008, `--phase-dir`/`--phase-number`/`--phase-req-ids` set env `GSD_GATE_PHASE_DIR`/`GSD_GATE_PHASE_NUMBER`/`GSD_GATE_PHASE_REQ_IDS`). `{random}` is new letters and digits on each call:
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
{phase_dir}
GSD_PHASE_DIR_END
PHASE_DIR=${PHASE_DIR%$'\n'}
IFS= read -rd '' PHASE_REQ_IDS <<'GSD_REQ_IDS_END' || true
{phase_req_ids}
GSD_REQ_IDS_END
PHASE_REQ_IDS=${PHASE_REQ_IDS%$'\n'}
IFS= read -rd '' PREDICATE_JSON <<'GSD_PREDICATE_{random}' || true
<hook.check.predicate as compact one-line JSON>
GSD_PREDICATE_{random}
PREDICATE_JSON=${PREDICATE_JSON%$'\n'}
command -v gsd_exec >/dev/null 2>&1 || { echo "ERROR: gsd_exec is not defined here: the gate did not run" >&2; exit 1; }
GATE_RESULT=$(gsd_exec check predicate --predicate "$PREDICATE_JSON" --phase-dir "${PHASE_DIR}" --phase-number "${PHASE_NUMBER}" --phase-req-ids "${PHASE_REQ_IDS}" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) && CHECK_EXIT=0 || CHECK_EXIT=$?
```
(Read the hook's `check` object in-context to pick the branch; a gate with neither is a malformed registry entry — skip with a warning.)

**A gate block that prints `is not defined here` halts, also with `onError: skip`.**

**Step 1 — did the CHECK COMMAND itself succeed?**
If the check command failed (non-zero `CHECK_EXIT`, empty output, or unparseable JSON):
- `onError == "halt"` → halt and surface command error.
- `onError == "skip"` → log a warning and continue to the next hook.

**Step 2 — read `GATE_RESULT.block` (boolean).** Only reached when command succeeded.

- If `hook.blocking == true` and `GATE_RESULT.block == true`: halt. (gap-analysis is always `blocking: false` so this branch is informational only.)
- If `hook.blocking == false` (advisory): if `GATE_RESULT.block == true` or non-empty `table`/`summary`, output the gap table and continue. Advisory gates never block phase completion.
- If `hook.blocking == true` and `GATE_RESULT.block == false`: continue silently.
