IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
read -r _p _x <<<"$(sed -E 's/--(ws|wave|force-mvp-gate)(=| +)("[^"]*"|'\''[^'\'']*'\''|[^ ]+)//g;s/--batch +[0-9]+(.* [0-9A-Za-z])/\1/' <<<"$GSD_ARGS" | tr " \t\"'" '\n\n\n\n' | grep -viE '^(-.*|phase)?$')"; set -- "$_p"
PHASE_NUMBER=$(gsd_run query init.phase-op ${GSD_WS:+--ws=${GSD_WS##* }} "${1}" --pick phase_number)
MVP_FLAG_ARG=""
if [[ "$GSD_ARGS" =~ (^|[[:space:]])--mvp([[:space:]]|$) ]]; then MVP_FLAG_ARG="--cli-flag"; fi
MVP_MODE=$(gsd_run query phase.mvp-mode "${PHASE_NUMBER}" ${GSD_WS:+--ws=${GSD_WS##* }} $MVP_FLAG_ARG --pick active)
EXECUTE_POST_HOOKS_JSON=$(gsd_run loop render-hooks execute:post --raw ${PHASE_NUMBER:+--phase} ${PHASE_NUMBER:+"$PHASE_NUMBER"} ${GSD_WS:+--ws=${GSD_WS##* }})
TDD_MODE=$(gsd_run loop render-hooks execute:post --active-cap tdd ${GSD_WS:+--ws=${GSD_WS##* }})
