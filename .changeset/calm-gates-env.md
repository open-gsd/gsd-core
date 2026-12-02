---
type: Changed
pr: 6960
---
**A gate command now reads the phase from `GSD_PHASE_NUMBER`, `GSD_PHASE_DIR` and `GSD_PHASE_REQ_IDS` instead of a pasted `${PHASE_NUMBER}` text** — a gate that still writes `${PHASE_NUMBER}` is now unevaluable. A `${GSD_PHASE_*}` placeholder must stand in plain double quotes in an allowed position, such as the value of a lowercase variable that stands alone (no command word after it), an argument of `test` or `echo`, or an argument after the script word of `sh` or `node`. A gate that holds a placeholder beside any other form (a code option such as `node -e`, `[[ ... ]]`, a pipe, a glob, a comment, `$(...)`, another `$`, a non-ASCII byte, `-v` or `-R` on `test` or `[`, or `-v` on `printf`) is unevaluable too: move that command into a script and pass the placeholder as its argument (`sh check.sh "${GSD_PHASE_NUMBER}"`). `docs/reference/gate-predicates.md`, "Allowed positions", lists every rule and size limit. (#5482)
