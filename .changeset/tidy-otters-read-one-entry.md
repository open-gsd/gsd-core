---
type: Fixed
pr: 8151
---
**GSD reads an empty `.git` folder as git reads it** — git passes over a `.git` folder without `HEAD`. GSD took it as a repository. It could stamp the commit of a parent repository in `STATE.md` and stop the scope of a `sub_repos` workspace. Such a folder is now no repository.
