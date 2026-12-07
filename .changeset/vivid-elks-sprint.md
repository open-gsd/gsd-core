---
type: Added
pr: 6960
---
**Closing a milestone no longer goes through while a capability still reports open work** — before, `/gsd-complete-milestone` archived the roadmap even when a blocking `ship:pre` gate still failed; now `milestone complete --confirm` refuses with `milestone_gate_blocked` (a blocking predicate gate of a capability that failed to load refuses; a gate that cannot run refuses under `onError: halt`, otherwise it only warns on stderr and the close goes on; cases and `--dry-run --check-gates` in "Ship-gate refusal" in `docs/CLI-TOOLS.md`). (#5482)
