---
type: Changed
pr: 5540
---
**Closing a milestone no longer goes through while a capability still reports open work** — before, `/gsd-complete-milestone` archived the roadmap even when a blocking `ship:pre` gate still failed; now `milestone complete --confirm` refuses with `milestone_gate_blocked`, and `milestone complete --dry-run` and `/gsd-audit-milestone` run the `ship:pre` gate commands and report every gate the close would refuse on in `would_refuse` and every gate that could not run in `gate_warnings`; gates with `blocking: false` and the `security` and `broken-windows` gates, which `ship.md` step 6 owns, are neither run nor listed. (#5482)
