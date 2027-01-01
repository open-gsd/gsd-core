# Close resolved todos (#2433)

Run this from `execute-phase.md`'s `close_phase_todos` step, after `update_roadmap`: it auto-closes the
todos whose `resolves_phase` matches this phase.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: no todo was moved" >&2; exit 1; }
shopt -s nullglob 2>/dev/null || setopt NULL_GLOB 2>/dev/null
PENDING_DIR=".planning/todos/pending"
COMPLETED_DIR=".planning/todos/completed"
mkdir -p "$COMPLETED_DIR"
PHASE_NUMBER="{phase_number}"
PHASE_NUM="${PHASE_NUMBER}"
#2576
normalize_phase_num() {
  printf '%s' "${1//\"/}" | sed 's/^0*\([0-9]\)/\1/'
}
PHASE_NUM_NORM=$(normalize_phase_num "$PHASE_NUM")
CLOSED=()
for TODO_FILE in "$PENDING_DIR"/*.md; do
  [ -f "$TODO_FILE" ] || continue
  RP=$(awk '/^---/{c++;next} c==1 && /^resolves_phase:/{print $2;exit} c==2{exit}' "$TODO_FILE" 2>/dev/null || true)
  RP_NORM=$(normalize_phase_num "$RP")
  [ -n "$RP_NORM" ] && [ "$RP_NORM" = "$PHASE_NUM_NORM" ] || continue
  mv "$TODO_FILE" "$COMPLETED_DIR/"
  CLOSED+=("$(basename "$TODO_FILE")")
done
if [ ${#CLOSED[@]} -gt 0 ]; then
  ADDED=(); REMOVED=()
  for f in "${CLOSED[@]}"; do ADDED+=("$COMPLETED_DIR/$f"); REMOVED+=("$PENDING_DIR/$f"); done
  echo "◆ Closed ${#CLOSED[@]} todo(s) for Phase ${PHASE_NUMBER}:"; printf '  ✓ %s\n' "${CLOSED[@]}"
  gsd_run query commit "docs(phase-${PHASE_NUMBER}): close ${#CLOSED[@]} resolved todo(s)" ${GSD_WS:+--ws=${GSD_WS##* }} --files "${ADDED[@]}" "{state_path}" --files-removed "${REMOVED[@]}"
fi
```

No matching todo: skip silently. The block never blocks the phase, which `update_roadmap` has already
marked complete. It exits 1 when `gsd_run` is missing: then no todo moves and every one stays pending. Run the
step again once `gsd_run` is back.
