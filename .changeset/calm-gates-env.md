---
type: Added
pr: 6960
---
**A gate command must hold each phase variable in plain double quotes in an allowed position** — a gate that places a `GSD_GATE_PHASE_*` variable where the shell can run its value as code is now unevaluable (`PS4="$GSD_GATE_PHASE_DIR"`, `sh -c "test -d $GSD_GATE_PHASE_DIR"`, `eval`, `trap`, a pipe, a glob, a comment, `$(...)`, `-v` or `-R` on `test` or `[`, `-v` on `printf`, a code option such as `node -e`). Allowed: the value of a lowercase variable that stands alone, an argument of a data command such as `test`, `echo`, `printf`, `cat` or `grep`, or an argument after the script word of a script runner such as `sh`, `node` or `python`. Move any other command into a script and pass the variable as its argument (`sh check.sh "$GSD_GATE_PHASE_NUMBER"`). `docs/reference/gate-predicates.md`, "Allowed positions", lists every rule and size limit. (#5482)
