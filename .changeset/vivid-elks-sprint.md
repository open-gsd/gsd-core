---
type: Added
pr: 6960
---
**Closing a milestone no longer goes through while a blocking `ship:pre` predicate gate still fails** — `milestone complete --confirm` now refuses with `milestone_gate_blocked`. The `security`, `broken-windows` and `check.query` gates stay with `/gsd-ship`. A capability that did not load only warns. A gate that cannot run refuses under `onError: halt`, otherwise it only warns. "Ship-gate refusal" in `docs/CLI-TOOLS.md` lists the cases and `--dry-run --check-gates`. `/gsd-audit-milestone` runs the same gate commands. It reports `gaps_found` for a gate that refuses or is skipped, or when its preview command fails. A `check.query` gate only warns. (#5482)
