---
type: Changed
pr: 6960
---
**Closing a milestone no longer goes through while a capability still reports open work** — before, `/gsd-complete-milestone` archived the roadmap even when a blocking `ship:pre` gate still failed; now `milestone complete --confirm` refuses with `milestone_gate_blocked`, and a gate that could not run prints a `warning:` line on stderr and appears in `gate_warnings`. (#5482)
