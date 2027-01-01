: "${GSD_WS?}"
if [ "$AUTO_MODE" = "true" ]; then
  FINAL_STATUS=$(REVIEW_PATH="${REVIEW_PATH}" node -e "
    const fs = require('fs');
    try {
      const content = fs.readFileSync(process.env.REVIEW_PATH, 'utf-8');
      const match = content.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
      console.log(match && /status:\s*(\S+)/.test(match[1]) ? match[1].match(/status:\s*(\S+)/)[1] : 'unknown');
    } catch (e) { console.log('unknown'); }
  " 2>/dev/null)
  # zsh-safe nullglob: the #2962 idiom (complete-milestone.md), each half behind `|| true` so the
  # other shell's missing builtin cannot abort a `set -e` caller; the caller's setting is restored.
  NG_WAS_SET=false; { shopt -q nullglob || [[ -o NULL_GLOB ]]; } 2>/dev/null && NG_WAS_SET=true
  shopt -s nullglob 2>/dev/null || true; setopt NULL_GLOB 2>/dev/null || true
  # A backup is exactly <stem>.iter<digits>.md, the name auto_iteration_loop writes; the glob also
  # takes .iter2-notes.md. Same rule in execute-phase/steps/code-review-disposition.md.
  BACKUP_FILES=()
  for _f in "${REVIEW_PATH%.md}".iter[0-9]*.md "${FIX_REPORT_PATH%.md}".iter[0-9]*.md; do
    _n=${_f##*/}; _n=${_n#*.iter}; _n=${_n%.md}
    case "$_n" in ''|*[!0-9]*) ;; *) BACKUP_FILES+=("$_f") ;; esac
  done
  [ "$NG_WAS_SET" = true ] || shopt -u nullglob 2>/dev/null || unsetopt NULL_GLOB 2>/dev/null || :
  # #5506: with COMMIT_DOCS=true the retained backups, and the removal of committed ones, are
  # committed so the tree stays clean. Untracked backups are only deleted.
  COMMIT_BACKUPS=()
  # Anything but a proven-clean final review RETAINS the backups. An unreadable or unparseable
  # review is not evidence of convergence, and retaining costs a few scratch files where deleting
  # costs the post-mortem trail the retention rule exists for.
  if [ "$FINAL_STATUS" = "clean" ]; then
    # Converged: the backups are spent scratch and go.
    if [ "${#BACKUP_FILES[@]}" -gt 0 ]; then
      if [ "$COMMIT_DOCS" = "true" ]; then
        for _f in "${BACKUP_FILES[@]}"; do
          if git ls-files --error-unmatch -- "$_f" >/dev/null 2>&1; then COMMIT_BACKUPS+=("$_f"); fi
        done
      fi
      rm -f "${BACKUP_FILES[@]}" 2>/dev/null || true
    fi
    BACKUP_ACTION="remove spent"
    BACKUP_HINT="the files are already deleted, so commit the removal yourself"
    BACKUP_HINT="$BACKUP_HINT (git add -u -- <the listed files>)"
    BACKUP_SKIP_HINT=" — $BACKUP_HINT"
  else
    echo "Iteration backups retained (final review status: ${FINAL_STATUS}) — post-mortem trail."
    if [ "$COMMIT_DOCS" = "true" ] && [ "${#BACKUP_FILES[@]}" -gt 0 ]; then
      COMMIT_BACKUPS=("${BACKUP_FILES[@]}")
    fi
    BACKUP_ACTION="retain"
    BACKUP_HINT="a rejected commit can leave them staged (git restore --staged)"
    BACKUP_SKIP_HINT=""
  fi
  # The guard is load-bearing: `query commit` given no path commits all of .planning/.
  if [ "${#COMMIT_BACKUPS[@]}" -gt 0 ]; then
    # --raw prints the hash, "committed", "nothing", "skipped" or "failed"; a policy skip exits 0,
    # so judge by output. A removal uses --files-removed, a retain --files.
    if [ "$FINAL_STATUS" = "clean" ]; then
      BACKUP_COMMIT=$(gsd_run query commit \
        "docs(${PADDED_PHASE}): ${BACKUP_ACTION} code review iteration backups" \
        ${GSD_WS:+--ws=${GSD_WS##* }} --files-removed "${COMMIT_BACKUPS[@]}" --raw) || { echo "query commit failed — see the error above." >&2; BACKUP_COMMIT=failed; }
    else
      BACKUP_COMMIT=$(gsd_run query commit \
        "docs(${PADDED_PHASE}): ${BACKUP_ACTION} code review iteration backups" \
        ${GSD_WS:+--ws=${GSD_WS##* }} --files "${COMMIT_BACKUPS[@]}" --raw) || { echo "query commit failed — see the error above." >&2; BACKUP_COMMIT=failed; }
    fi
    case "$BACKUP_COMMIT" in
      nothing|committed) ;; # unchanged, or committed without a hash
      skipped)
        echo "Note: commit skipped by the commit_docs policy (per-phase override or" \
          "gitignored .planning); iteration backups not committed:" \
          "$(printf '%q ' "${COMMIT_BACKUPS[@]}")${BACKUP_SKIP_HINT}" ;;
      ''|*[!0-9a-f]*)
        echo "Warning: iteration backup commit failed (${BACKUP_COMMIT:-no output});" \
          "${BACKUP_HINT}: $(printf '%q ' "${COMMIT_BACKUPS[@]}")" ;;
    esac
  fi
fi
