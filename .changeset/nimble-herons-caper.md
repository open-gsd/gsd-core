---
type: Fixed
pr: 7988
---
**`--prompt-file` accepts only a file in the project folder or the git worktree root** — `dispatch-isolation` and `inspect-dispatch-isolation` refuse a file in another folder. The worktree root is that of the worktree that the command runs in. `--cwd` and `--project-dir` set where the command runs. A relative path starts at the project folder. The command follows links. (#7973)
