---
type: Changed
pr: 7022
---
**Root resolution outside the Project Context seam is now a lint error** — a source file, hook or workflow that resolved the checkout root with its own `git rev-parse --show-toplevel` or `--git-common-dir`, or called a retired root resolver, could drift from the root the rest of the process used, and nothing failed when it did; `local/no-raw-root-resolution` now rejects both in `src/`, `bin/`, `gsd-core/bin/` and `hooks/`, and `lint:ci` runs a matching check over `gsd-core/workflows/` shell. The eleven argv sites that remained (milestone release tags, base-branch detection, gate evaluation scope, worktree residue sweep and the two path-guard hooks) now go through `probeGitTopLevel` / `probeGitDirs` in `src/project-context.cts` with the same argv, and twelve workflow lines in `code-review`, `execute-phase`, `pr-branch`, `quick`, `review` and `undo` read the root from `gsd_run query project-context`. ADR-4908 is Accepted.
