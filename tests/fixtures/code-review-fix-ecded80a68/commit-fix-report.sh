# Source commit ecded80a68, gsd-core/workflows/code-review-fix.md, step commit_fix_report. Kept as the old behavior
# that review.fix-finish is compared with (#7878). Comment lines of the source are left out.
: "${GSD_WS?}"
HAS_STATUS=invalid
if [ -f "${FIX_REPORT_PATH}" ]; then
  HAS_STATUS=$(FIX_REPORT_PATH="${FIX_REPORT_PATH}" node -e "
    const fs = require('fs');
    const content = fs.readFileSync(process.env.FIX_REPORT_PATH, 'utf-8');
    const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
    if (match && /status:/.test(match[1])) { console.log('valid'); } else { console.log('invalid'); }
  " 2>/dev/null)

  if [ "$HAS_STATUS" = "valid" ]; then
    echo "REVIEW-FIX.md created at ${FIX_REPORT_PATH}"
  else
    echo "Warning: REVIEW-FIX.md has invalid frontmatter (no status field). Not committing REVIEW-FIX.md."
    echo "Agent may have produced malformed output. Review manually: ${FIX_REPORT_PATH}"
    FIX_REPORT_DIRTY=$(git status --porcelain -- "${FIX_REPORT_PATH}" 2>/dev/null)
    if [ -n "$FIX_REPORT_DIRTY" ]; then
      echo "The working tree stays dirty: /gsd:ship will ask you to commit or stash until ${FIX_REPORT_PATH} is fixed and committed, or deleted."
    fi
  fi
else
  echo "Warning: REVIEW-FIX.md not found at ${FIX_REPORT_PATH}."
  echo "Agent may have failed before writing report."
  echo "Check git log for any fix(${PADDED_PHASE}) commits that were applied."
fi

if [ "$COMMIT_DOCS" = "true" ]; then
  COMMIT_FILES=()
  COMMIT_MSG="docs(${PADDED_PHASE}): update code review report"
  if [ "$HAS_STATUS" = "valid" ]; then
    COMMIT_FILES+=("${FIX_REPORT_PATH}")
    COMMIT_MSG="docs(${PADDED_PHASE}): add code review fix report"
  fi
  if [ "$AUTO_MODE" = "true" ] && [ -f "${REVIEW_PATH}" ]; then
    COMMIT_FILES+=("${REVIEW_PATH}")
  fi
  REMOVED=()
  if [ "$AUTO_MODE" = "true" ] && [ ! -f "${FIX_REPORT_PATH}" ] && [ ! -f "${FIX_REPORT_PATH%.md}.previous.md" ] &&
    git ls-files --error-unmatch -- "${FIX_REPORT_PATH}" >/dev/null 2>&1; then
    REMOVED=(--files-removed "${FIX_REPORT_PATH}")
  fi
  if [ "${#COMMIT_FILES[@]}" -gt 0 ]; then
    gsd_run query commit "$COMMIT_MSG" ${GSD_WS:+--ws=${GSD_WS##* }} --files "${COMMIT_FILES[@]}" ${REMOVED[@]+"${REMOVED[@]}"}
  elif [ "${#REMOVED[@]}" -gt 0 ]; then
    gsd_run query commit "$COMMIT_MSG" ${GSD_WS:+--ws=${GSD_WS##* }} --files-removed "${FIX_REPORT_PATH}"
  fi
fi
