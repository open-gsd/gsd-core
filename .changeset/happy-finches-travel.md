---
type: Changed
pr: 0
---
**The remaining `gsd-tools` commands refuse arguments they used to ignore** — an undeclared flag or a surplus word is now a usage error (exit 1), and `from-gsd2`, `intel update`, the `capability` install/update/outdated commands and `worktree` create, reap-orphans and cleanup-wave refuse it before doing anything. Most value flags given without their value are refused with `Missing value for --name`. `worktree` refusals exit 2, including a bad `--mode` or `--observed-fork-base` on `worktree base-check`, which no longer prints a stack trace. `windows` refusals report `windows_usage`. `skill-manifest --output` is refused: use `--write` or `--skills-dir`. (#6090)
