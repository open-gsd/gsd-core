---
type: Fixed
pr: 7322
---
**A quick run whose executors go on past ten minutes no longer has its later executor dispatches refused** — quick recorded its sequential isolation decision with no run key and sent no dispatch marker, so once the record aged past the isolation guard's 10-minute trust window the guard fell back to the worktree answer and denied every later flag-less executor with "missing isolation=\"worktree\""; quick now keys the record and the executor prompt with the same `quick-<id>` token, so the guard's existing aged-degrade rule keeps that run's decision, and only that run's.
