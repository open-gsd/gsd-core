---
type: Fixed
pr: 6960
---
**Closing a milestone no longer goes through while a capability still reports open work** — before, `/gsd-complete-milestone` archived the roadmap even when a blocking `ship:pre` gate still failed; now `milestone complete --confirm` refuses with `milestone_gate_blocked` (a gate that cannot run refuses the close under `onError: halt`, otherwise prints one stderr warning and the close goes on; cases and `--dry-run --check-gates` in "Ship-gate refusal" in `docs/CLI-TOOLS.md`). (#5482)
