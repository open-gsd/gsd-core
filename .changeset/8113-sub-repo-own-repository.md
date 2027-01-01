---
type: Fixed
pr: 8139
---
**GSD uses a `sub_repos` folder only when it is its own git repository** — git answered for other folders from the parent project. Thus `commit-to-subrepo` committed into the parent. `commit-to-subrepo` and `pr-subrepo` now stop with an error that names the folder. `/gsd-pr-branch`, release tagging and the gates do not use it. `/gsd-new-workspace` does not list a folder without its own `.git` entry. Run `git init` in the folder or remove it from `planning.sub_repos`. (#8113)
