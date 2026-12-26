# Closed-Phase Gate (#3569)

The init JSON includes `phase_status` — one of `Pending | Planned | In Progress | Executed | Complete | Needs Review`. `Complete` means the phase has all summaries AND a `VERIFICATION.md` with `status: passed`, or reads `skipped` (`workflow.verifier: false`, #6943). Replanning a closed phase silently rewrites plan docs that no longer match the shipped code, so the workflow must hard-stop here unless the operator explicitly overrides.

Write the init JSON's `phase_status`, `phase_number`, `phase_name` and `verification_path` over the `{…}` placeholders (if the JSON has no `verification_path`, as for a `skipped` phase, write `phase_dir` there), then:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
FORCE_REPLAN=false
if [[ "$GSD_ARGS" =~ (^|[[:space:]])--force([[:space:]]|$) ]]; then
  FORCE_REPLAN=true
fi
# Names and paths come from the roadmap: read them as literal text.
IFS= read -rd '' PHASE_STATUS <<'GSD_PHASE_STATUS_END' || true
{phase_status}
GSD_PHASE_STATUS_END
PHASE_STATUS=${PHASE_STATUS%$'\n'}
IFS= read -rd '' PHASE_NUMBER <<'GSD_PHASE_END' || true
{phase_number}
GSD_PHASE_END
PHASE_NUMBER=${PHASE_NUMBER%$'\n'}
IFS= read -rd '' PHASE_NAME <<'GSD_PHASE_NAME_END' || true
{phase_name}
GSD_PHASE_NAME_END
PHASE_NAME=${PHASE_NAME%$'\n'}
IFS= read -rd '' VERIFICATION_PATH <<'GSD_VERIFICATION_PATH_END' || true
{verification_path}
GSD_VERIFICATION_PATH_END
VERIFICATION_PATH=${VERIFICATION_PATH%$'\n'}

if [ "${PHASE_STATUS}" = "Complete" ]; then
  if [[ "$GSD_ARGS" =~ (^|[[:space:]])--reviews([[:space:]]|$) ]]; then
    # --reviews on a closed phase is never legitimate — concerns belong in a
    # new phase or issue against the closed phase's commits.
    cat <<EOF >&2
Phase ${PHASE_NUMBER} (${PHASE_NAME}) is already CLOSED.
/gsd:plan-phase --reviews cannot replan a closed phase. If the review surfaced
real concerns, open a follow-up phase or file an issue against the closed
phase's commits. There is no --force override for --reviews on a closed phase.
EOF
    exit 1
  fi
  if [ "$FORCE_REPLAN" != "true" ]; then
    cat <<EOF >&2
Phase ${PHASE_NUMBER} (${PHASE_NAME}) is already CLOSED.
Replanning a closed phase will overwrite plan docs that no longer match the
shipped code. If you intentionally want to replan over closed work, re-run
with: /gsd:plan-phase ${PHASE_NUMBER} --force ${GSD_WS}

Otherwise, to view what shipped, see: ${VERIFICATION_PATH}
EOF
    exit 1
  fi
  # FORCE_REPLAN=true: continue, but emit a banner so the operator sees the
  # decision in the transcript and in any committed plan docs.
  echo "WARNING: Replanning CLOSED phase ${PHASE_NUMBER} under --force. Verify the closeout was wrong before committing new plan docs." >&2
fi
```

The gate fires only when `init plan-phase`'s `phase_status` is `Complete` — the Phase Status Module's COMPLETE rung, i.e. `isPhaseComplete` reports complete (a fresh `passed` VERIFICATION.md, or `skipped`; a stale one reads `Executed` and does not trip the gate). `Executed` and `Needs Review` are not gated — those states mean planning was finished but verification did not pass (or has gone stale), and replanning is a legitimate next step.
