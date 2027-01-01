---
type: Fixed
pr: 8151
---
**GSD reads an empty `.git` folder as git reads it** — git passes over a `.git` folder without `HEAD`, but GSD took it as a repository. Such a folder is now no repository for the commit stamp in `STATE.md`, the scope of the gates and `new-workspace`. The quick-batch and commit verbs read it the same way. A folder in `planning.sub_repos` that holds only a bare repository is not supported for batches. The git verbs work in its worktrees.
