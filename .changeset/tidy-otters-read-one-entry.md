---
type: Fixed
pr: 8151
---
**GSD reads an empty `.git` folder as git reads it** — git passes over a `.git` folder without `HEAD`, but GSD took it as a repository. The commit stamp in `STATE.md`, the scope of the gates, the list of `new-workspace` and the quick-batch and commit verbs now read such a folder as git does.
