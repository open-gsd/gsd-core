---
type: Added
pr: 6960
---
**Closing a milestone no longer goes through while a capability still reports open work** — before, `/gsd-complete-milestone` archived the roadmap even when a blocking `ship:pre` gate still failed; now `milestone complete --confirm` refuses with `milestone_gate_blocked`, and a gate that could not run under `onError: skip` prints a `warning:` line on stderr and appears in `gate_warnings` (under `onError: halt` it refuses the close). `milestone complete --dry-run` and `/gsd-audit-milestone` now run each blocking `ship:pre` gate command once per phase (see "Ship-gate refusal" in `docs/CLI-TOOLS.md`). (#5482)
