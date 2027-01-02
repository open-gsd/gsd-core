---
type: Fixed
pr: 8151
---
**GSD reads an empty `.git` folder as git reads it** — git passes over a `.git` folder without `HEAD`, but GSD took it as a repository. Such a folder is now no repository for the commit stamp in `STATE.md`, the scope of the gates and `new-workspace`. The quick-batch and commit verbs, the state freshness of the status line and the session hook that sets `PATH` read it the same way. The search for the project folder passes such a folder too, so a command from a sub-folder reads the project config. `git commit-changes`, `git commit-plan` and `query commit` do not commit the files of a listed sub-repo that does not answer. A folder in `planning.sub_repos` that holds only a bare repository is not supported for batches. The git verbs work in its worktrees.
