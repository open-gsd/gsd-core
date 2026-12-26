IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
IFS= read -rd '' PHASE_NUMBER <<'GSD_PHASE_END' || true
{phase_number}
GSD_PHASE_END
PHASE_NUMBER=${PHASE_NUMBER%$'\n'}
# shellcheck disable=SC2086 # the validated command is a family and subcommand: splitting it into two words is intended
# you fill the placeholders from the envelope
gsd_run ${ref.command} --phase "${context.phase}" ${GSD_WS:+--ws=${GSD_WS##* }} --raw
