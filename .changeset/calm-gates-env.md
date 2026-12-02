---
type: Changed
pr: 5540
---
**A gate command now reads the phase from `GSD_PHASE_NUMBER`, `GSD_PHASE_DIR` and `GSD_PHASE_REQ_IDS` instead of a pasted `${PHASE_*}` text** — a gate that writes `'${PHASE_NUMBER}'` (in any quoting form) or leaves a `${GSD_PHASE_*}` placeholder outside plain double quotes is now unevaluable, so write `"${GSD_PHASE_NUMBER}"`. A double-quoted placeholder is also unevaluable outside the allowed positions (an assignment value, a redirection target, an argument of a data command such as `test` or `echo`, or an argument after the script of `node`, `sh` and the like), and in a text that also holds a pipe, `(`, `$(`, a backtick, `<<` or a standalone `{` or `}`, so assign it to a variable first or pass it as an argument, and move a pipe or command substitution into a script; `docs/reference/gate-predicates.md`, "Allowed positions", lists them. (#5482)
