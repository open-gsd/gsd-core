---
type: Added
pr: 6960
---
**Closing a milestone no longer goes through while a capability still reports open work** — before, `/gsd-complete-milestone` archived the roadmap even when a blocking `ship:pre` gate still failed; now `milestone complete --confirm` refuses with `milestone_gate_blocked`, and a capability that failed to load refuses it too (reason `capability_load_failed`); a gate that could not run under `onError: skip`, and a `check.query` gate whatever its `onError`, print a `warning:` line on stderr and appear in `gate_warnings` (a gate that started and could not be evaluated under `onError: halt` refuses the close; a milestone with no phase directory runs no gate, warns and closes). `milestone complete --dry-run --check-gates` lists the refusals the close would make as `would_refuse`; it and `/gsd-audit-milestone` run each blocking `ship:pre` gate command once per phase (plain `--dry-run` runs none) (see "Ship-gate refusal" in `docs/CLI-TOOLS.md`). (#5482)
