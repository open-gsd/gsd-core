---
type: Fixed
pr: 7014
---
**A verify command that `cd`s into the main checkout from a linked worktree now gets the `outside_root` warning** — `check verify-command-paths` compared `cd` and `npm --prefix` targets against the project root, which is the main checkout when the executor runs in a linked worktree, so an orchestrator-absolute path into the main checkout counted as inside and the command ran against the wrong tree (#4767). The probe now compares targets against the worktree root; the result is still a warning, never a blocker. (#6045)
