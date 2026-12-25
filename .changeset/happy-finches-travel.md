---
type: Changed
pr: 7572
---
**The remaining `gsd-tools` commands refuse arguments they used to ignore** — an undeclared flag, a surplus word (such as an unquoted `generate-slug my feature`, or an id beside `capability update --all`), a misplaced `--task-content` and most value flags given without their value are now usage errors, refused before `from-gsd2`, `intel update`, the `capability` install/update/outdated commands and `worktree` create, reap-orphans and cleanup-wave do anything. The exit code is 1, except that `worktree` refusals exit 2 (including a bad `--mode` or `--observed-fork-base` on `worktree base-check`, which no longer prints a stack trace), and `windows` refusals report `windows_usage`. `skill-manifest --output` is refused: use `--write` or `--skills-dir`. (#6090)
