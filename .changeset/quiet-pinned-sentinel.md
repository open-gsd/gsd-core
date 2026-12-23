---
type: Fixed
pr: 7347
---
**Sequential executors no longer halt with `pin-unbound` after a replace-all substitution with the shell-quoted root** — filling every `{PINNED_ROOT}` also rewrote the unbound-pin check, so a correct root failed the guard. (#6995)
