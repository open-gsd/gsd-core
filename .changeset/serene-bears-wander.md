---
type: Changed
pr: 0
---
**Five commands moved to a second launcher, `gsd_exec`. `gsd_run` is now a plain command** — `gsd_run` and `gsd-tools` refuse `run-with-timeout`, `check predicate`, `check prohibition-enforcement`, `capability install` and `capability update`. Therefore a script must now call `gsd_exec <command>` for each of them. Claude Code allows `gsd_run` without a prompt and asks before `gsd_exec`. Other runtimes call both launchers by their full path, so run the installer again after you move an install. `gsd_run` also writes only where GSD writes. These places are the planning folder, the temporary folders, the instruction file, and the worktree and configuration folders. For `generate-claude-md`, `generate-claude-profile` and `claude_md_path`, they also include any `.md` file in the project. Use `gsd_exec` to write a different path, to enable or disable `commit-docs-guard` and to run `worktree set-baseref`. The installer adds no `gsd-tools` rule. (#7875)
