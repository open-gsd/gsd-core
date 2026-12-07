---
type: Added
pr: 6960
---
**Closing a milestone no longer goes through while a blocking `ship:pre` predicate gate still fails (`security`, `broken-windows` and `check.query` gates stay with `/gsd-ship`)** — before, `/gsd-complete-milestone` archived the roadmap even when a blocking `ship:pre` gate still failed; now `milestone complete --confirm` refuses with `milestone_gate_blocked` (a capability that failed to load only warns; a gate that cannot run refuses under `onError: halt`, otherwise it only warns on stderr and the close goes on; cases and `--dry-run --check-gates` in "Ship-gate refusal" in `docs/CLI-TOOLS.md`). `/gsd-complete-milestone --ws <name>` now audits and closes that workstream. `/gsd-audit-milestone` now runs the same gate commands and reports `gaps_found` for a gate that refuses or is skipped. (#5482)
