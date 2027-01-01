# Threat-ID checks

## Before planning

**Threat-ID uniqueness (#4683 — applies whether or not the security hook is active):** if the init payload's `threat_id_duplicate_count` is non-zero, init reports `threat_id_duplicates` — each `T-{phase}-NN` ID claimed by more than one live PLAN file in this phase. Surface the list to the planner spawn prompt in step 8 — "these threat IDs are already claimed by earlier plans in this phase: {list}; number new registers continuing after the phase's highest in-use `T-{phase}-NN`". Regardless of the count, include the numbering rule in the planner spawn prompt whenever this phase already has PLAN files: threat IDs are unique within a phase, and new registers continue after the highest in-use `T-{phase}-NN` — the count only reports an EXISTING collision, it cannot prevent the first one. The reserved `T-{phase}-SC` row is never listed. execute-phase hard-stops on a non-empty list regardless of what happened here.

## After planning

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

After plan writes and before committing phase plans, scan fresh. Bind `PHASE` to the target phase and `GSD_WS` to the normalized `--ws name` option (a set but empty string for root scope). Callers supply these values from their init or dispatch context. Missing scope, missing phase, command failures, and invalid payloads block the commit. The scan reports IDs claimed by multiple readable live PLAN files, with the reserved SC row exempt. The `init.plan-phase` producer can omit unreadable files or files in unreadable or truncated directories. An empty result only clears the plans the producer scanned.

```bash
if [[ -z "${GSD_WS+x}" ]]; then
  echo "BLOCKED: threat-ID scan needs explicit workstream scope" >&2
  exit 1
fi
GSD_WS="${GSD_WS:-}"
if [[ -z "${PHASE:-}" ]]; then
  echo "BLOCKED: threat-ID scan needs a phase" >&2
  exit 1
fi
THREAT_SCAN=$(gsd_run query init.plan-phase ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE}" --skip-prior-verify-commands) || { echo "BLOCKED: threat-ID scan failed" >&2; exit 1; }
if [[ "$THREAT_SCAN" == @file:* ]]; then THREAT_SCAN=$(cat "${THREAT_SCAN#@file:}") || { echo "BLOCKED: cannot read threat-ID scan payload" >&2; exit 1; }; fi
THREAT_ID_ISSUES=$(printf '%s' "$THREAT_SCAN" | node -e 'const j=JSON.parse(require("fs").readFileSync(0).toString("utf8"));if(j.phase_found===false)throw new Error("threat-ID scan phase not found");if(j.phase_found!==true||!Array.isArray(j.threat_id_duplicates)||j.threat_id_duplicate_count!==j.threat_id_duplicates.length)throw new Error("invalid threat-ID scan");const issues=j.threat_id_duplicates.map(d=>{if(typeof d.id!=="string"||!Array.isArray(d.plans)||d.plans.length<2)throw new Error("invalid duplicate claim");return {plan:d.plans.join(", "),dimension:"threat_id_uniqueness",severity:"blocker",required_property:"A numbered threat ID is claimed by at most one live plan in the phase.",description:d.id+" claimed by "+d.plans.join(", "),fix_hint:"Assign the colliding row a new phase threat ID and update its references."}});process.stdout.write(JSON.stringify(issues))') || { echo "BLOCKED: cannot validate threat-ID scan" >&2; exit 1; }
```

### Planner commit

Bind `PHASE` and `GSD_WS` from the dispatch context. Scan before the agent commit, including revision mode. Fix IDs and references in newly authored rows, then rescan. Preserve prior committed IDs. On unresolved collisions, return `## PLANNING INCONCLUSIVE` with the structured `threat_id_uniqueness` issues and leave plans uncommitted. A scan failure also blocks the commit. Use the revision routing below only in plan-phase. Import has its own commit guard.

When the scan succeeds with an empty issue list, append the fence below to the scan fence and run them together as one Bash invocation. Do not run this commit fence on its own or with unresolved issues.

```bash
if [[ -z "${GSD_WS+x}" ]]; then
  echo "BLOCKED: threat-ID scan needs explicit workstream scope" >&2
  exit 1
fi
if [[ "${THREAT_ID_ISSUES:-}" != '[]' ]]; then
  echo "BLOCKED: phase commit requires a clear threat-ID scan" >&2
  exit 1
fi
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root) || exit
: "${PLANNING_ROOT:?}"
gsd_run query commit ${GSD_WS:+--ws=${GSD_WS##* }} "docs($PHASE): create phase plan" --files \
  "${PLANNING_ROOT}"/phases/"$PHASE"-*/"$PHASE"-*-PLAN.md "${PLANNING_ROOT}/ROADMAP.md"
```

### Plan-checker use

Skip this dimension for `quick`, `quick-full`, and `quick-batch-item` modes. Consume the fresh `<threat_id_issues>` from the orchestrator. Each entry is a BLOCKER under `threat_id_uniqueness`; include every claiming plan and return `## ISSUES FOUND`. For phase planning with no fresh payload, run § After planning above binding `PHASE` and `GSD_WS` from verification context (empty workstream option for root scope, assign `GSD_WS=""` explicitly). Never trust the pre-planner scan. The scan checks claims across distinct live PLAN files. The reserved SC row is exempt.

### Revision routing

Before counting issues in step 12, include the fresh threat-ID issues once. Drop checker entries under `threat_id_uniqueness` and use only the fresh scan for that dimension. If it returns the same collision more than once, deduplicate by threat ID and the sorted set of claiming plans. With no checker result, including after a collision-only revision, count only the fresh threats. When a collision remains at the revision limit or a checker-driven stall, display `THREAT_ID_ISSUES` and stop before accepting or advancing. Apply this same terminal check when the pre-commit scan finds a collision after revisions are exhausted. Never offer a bypass for this blocker.

If `THREAT_ID_ISSUES` is non-empty (`[]` means empty), merge these BLOCKER issues into the checker result and enter step 12 before accepting or committing plans. When general verification is skipped, send these issues directly to step 12. Rescan after revision; at the revision limit stop with the collision list rather than force-commit colliding plans. If empty and verification is skipped, continue to step 13 without dispatching a checker. Otherwise follow the normal checker route. Give the fresh JSON to the checker as `<threat_id_issues>`. A scan error blocks planning with its diagnostic. The execute-phase gate remains the backstop.

### Revision stall

On the collision-only path, `prev_issue_count` resets to `Infinity` and only the iteration cap terminates repeated revisions. When stalled (`issue_count >= prev_issue_count`) and threat-ID issues remain, display `THREAT_ID_ISSUES` and STOP before accepting or advancing. Only when the scan is clear may the following stall options run.

**Stall detection:** If `issue_count >= prev_issue_count`:
  Display: `Revision loop stalled — issue count not decreasing ({issue_count} issues remain after {N} iterations)`

  **If `stall_reentry_count < 2`:**
    Ask user:
      Question: "Issues remain after {N} revision attempts with no progress. Proceed with current output?"
      Options: "Proceed anyway" | "Adjust approach"
    If "Proceed anyway": accept current plans and continue to step 13.
    If "Adjust approach": increment `stall_reentry_count`, open freeform discussion, then re-enter step 8 (full replanning). Note: re-entry resets `iteration_count` and `prev_issue_count` but `stall_reentry_count` persists across re-entries and is capped at 2.

  **If `stall_reentry_count >= 2`:**
    Display: `Stall persists after 2 re-planning attempts. The following issues could not be resolved automatically:`
    List the remaining issues from the checker.
    Suggest: "Consider resolving these issues manually or running `/gsd:debug` to investigate root causes."
    Options: "Proceed anyway" | "Abandon"
    If "Proceed anyway": accept current plans and continue to step 13.
    If "Abandon": stop workflow.

## After a bounce: commit

Plan bounce runs this after § After planning. Set `GSD_WS`, `PHASE_DIR` and `padded_phase`. The value of `GSD_WS` is the one of § After planning. `PHASE_DIR` is the phase directory in use: init's `phase_dir`, or `expected_phase_dir` when step 2 created it. `padded_phase` comes from init. Append this fence to the scan fence. Run them together as one Bash invocation, only when the scan is clear and at least one bounced plan survives.

```bash
if [[ -z "${GSD_WS+x}" ]]; then
  echo "BLOCKED: threat-ID scan needs explicit workstream scope" >&2
  exit 1
fi
if [[ "${THREAT_ID_ISSUES:-}" != '[]' ]]; then
  echo "BLOCKED: phase commit requires a clear threat-ID scan" >&2
  exit 1
fi
: "${PHASE_DIR:?}"
gsd_run query commit ${GSD_WS:+--ws=${GSD_WS##* }} "refactor(${padded_phase}): bounce plans through external refinement" --files "${PHASE_DIR}"/*-PLAN.md
```
