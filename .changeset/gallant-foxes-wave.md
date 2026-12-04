---
type: Changed
pr: 6998
---
**The gate, check, planning-snapshot and verification functions take the resolved project context** — the 110 functions behind `check`, `verify`, `gap-analysis`, `planning inspect`, `refactor` and the health diagnostic (the `gate-*` modules, `check-command-router.cts`, `gap-checker.cts`, `planning-inspect.cts`, `planning-snapshot.cts`, `verification.cts`, `health-diagnostic.cts`) now take a `ProjectContext` instead of a hand-resolved string root, and the 15 gate entry points take `ctx` in place of the `projectDir` option, as the seventh step of moving every library function below the verbs onto the context (ADR-4908); CLI behavior is unchanged. (#6936)
