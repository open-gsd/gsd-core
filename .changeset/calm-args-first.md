---
type: Fixed
pr: 7080
---
**A phase argument followed by more lines or text now resolves in verify-work, secure-phase, validate-phase, ui-review, eval-review, extract-learnings and ship** — the typed text was joined into one string (and a stray apostrophe emptied it), so `6` plus queued next-step lines failed to resolve a phase. The first token is the phase; extra text is ignored and the workflow prints one notice saying so. new-milestone keeps its first line whole and drops later lines. (#6684)
