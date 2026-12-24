---
type: Added
pr: 6960
---
**Closing a milestone no longer goes through while a blocking `ship:pre` predicate gate still fails (`security`, `broken-windows` and `check.query` gates stay with `/gsd-ship`)** — `milestone complete --confirm` now refuses with `milestone_gate_blocked` (a capability that failed to load only warns; a gate that cannot run refuses under `onError: halt`, otherwise it only warns; cases and `--dry-run --check-gates` in "Ship-gate refusal" in `docs/CLI-TOOLS.md`), `/gsd-complete-milestone --ws <name>` audits and closes that workstream, and `/gsd-audit-milestone` runs the same gate commands and reports `gaps_found` for a gate that refuses or is skipped, or when its preview command fails (a `check.query` gate only warns). (#5482)
