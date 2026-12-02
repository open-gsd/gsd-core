---
type: Changed
pr: 5540
---
**A gate command now reads the phase from `GSD_PHASE_NUMBER`, `GSD_PHASE_DIR` and `GSD_PHASE_REQ_IDS` instead of a pasted `${PHASE_*}` text** — a gate that still writes `${PHASE_NUMBER}`, or puts a `${GSD_PHASE_*}` placeholder outside plain double quotes, is now unevaluable. Write `"${GSD_PHASE_NUMBER}"` as an assignment value, as an argument of a data command such as `test` or `echo`, as the path operand of `find`, or after the script word of `sh` or `node`. A gate that used `[[ ... ]]`, `(( ... ))`, `let`, `unset`, `test -v` or `source <(...)` with a placeholder is unevaluable too: write `[ "${GSD_PHASE_NUMBER}" = 1 ]`. A quote, `$(...)`, a backtick or a pipe in a gate text that holds a placeholder is refused as well, so move such a command into a script and pass the placeholder as its argument (`sh check.sh "${GSD_PHASE_NUMBER}"`). `docs/reference/gate-predicates.md`, "Allowed positions", lists every rule and size limit. (#5482)
