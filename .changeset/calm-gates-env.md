---
type: Changed
pr: 5540
---
**A gate command now reads the phase from `GSD_PHASE_NUMBER`, `GSD_PHASE_DIR` and `GSD_PHASE_REQ_IDS` instead of a pasted `${PHASE_*}` text** — before, `'${PHASE_NUMBER}'` was rewritten into the command; now that spelling (in every quoting form, `"${PHASE_DIR}"` included) and any `${GSD_PHASE_*}` placeholder not in plain double quotes make the gate unevaluable, so change it to `"${GSD_PHASE_NUMBER}"`; a double-quoted placeholder inside text that a command runs as code (`docs/reference/gate-predicates.md`, "Commands that run text", lists them), and any placeholder in a gate that runs `xargs` without `-0`, `-d`, `--null` or `--delimiter`, are unevaluable too, so pass the value as an argument or read the variable in single-quoted text; a placeholder after `$(` or a backtick (even in double quotes), or after an unquoted `<<`, `$'`, a quote inside `${...}` or a `#` that starts a word, is unevaluable too, so assign it to a variable first. (#5482)
