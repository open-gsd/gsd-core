IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
read -r _p _x <<<"$(sed -E 's/--(ws|wave|force-mvp-gate)(=| +)("[^"]*"|'\''[^'\'']*'\''|[^ ]+)//g;s/--batch +[0-9]+(.* [0-9A-Za-z])/\1/' <<<"$GSD_ARGS" | tr " \t\"'" '\n\n\n\n' | grep -viE '^(-.*|phase)?$')"; set -- "$_p"
PHASE_NUMBER=${PHASE_NUMBER:-$(gsd_run query init.phase-op ${GSD_WS:+--ws=${GSD_WS##* }} "${1}" --pick phase_number)}
DISCUSS_PRE_HOOKS_JSON=$(gsd_run loop render-hooks discuss:pre --raw ${PHASE_NUMBER:+--phase} ${PHASE_NUMBER:+"$PHASE_NUMBER"} ${GSD_WS:+--ws=${GSD_WS##* }})
