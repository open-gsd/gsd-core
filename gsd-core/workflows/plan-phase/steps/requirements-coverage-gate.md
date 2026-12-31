# Requirements Coverage Gate (plan-phase step 13)

This file is Read, not textually substituted: wherever a snippet below shows `$ARGUMENTS`, write the parent command's original argument string there (#4772).

## 13. Requirements Coverage Gate

Verify each phase requirement has a plan. **Skip if:** `phase_req_ids` is null or TBD.

**Step 1: Collect the IDs live plans claim**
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
PLAN_REQS=$(set -o pipefail; gsd_run query phase.list-plans ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_NUMBER}" | jq -r '.plans[]' | tr -d '\r' | while IFS= read -r p; do FM=$(gsd_run query frontmatter.get "{project_root}/$p" --field requirements --raw) || exit; case $FM in (*'"error":'*) echo "$p" >&2; esac; jq -r '(arrays|.[]),.|strings|splits("[,[:space:]]+")|select(.!="")' <<<"$FM" || exit; done | tr -d '\r' | sort -u) || { echo "Could not read the plans" >&2; exit 1; }
```
Exit 1: surface the error and stop; it is not a gap. A path on stderr: a plan whose `requirements` did not read; name it.

**Step 2: Compare.** A REQ-ID in `phase_req_ids` is covered ✓ only if it equals a `PLAN_REQS` line exactly, else uncovered ✗.

**Step 3: Check CONTEXT.md features.** A `<decisions>` feature no plan `<objective>` mentions is potentially dropped.

**Step 4: Report**

If all requirements covered and no dropped features:
```
✓ Requirements coverage: {N}/{N} REQ-IDs covered by plans
```
→ Proceed to step 13a.

If gaps found:
```
## ⚠ Requirements Coverage Gap

{M} of {N} phase requirements are not assigned to any plan:

| REQ-ID | Description | Plans |
|--------|-------------|-------|
| {id} | {from REQUIREMENTS.md} | None |

{K} CONTEXT.md features not found in plan objectives:
- {feature_name} — described in CONTEXT.md but no plan covers it

Options:
1. Re-plan to include missing requirements (recommended)
2. Move uncovered requirements to next phase
3. Proceed anyway — accept coverage gaps
```

If `TEXT_MODE` is true, present the options as a plain-text numbered list, else with AskUserQuestion.
