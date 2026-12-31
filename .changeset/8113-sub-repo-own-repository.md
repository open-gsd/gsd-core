---
type: Fixed
pr: 8139
---
**GSD uses a `sub_repos` folder only when it is its own git repository** — git answered for other folders from the parent project. Thus `commit-to-subrepo` committed into the parent. `commit-to-subrepo` and `pr-subrepo` now stop with an error that names the folder. `/gsd-pr-branch` skips it and says why. Release tagging and the gates do not use it. `/gsd-new-workspace` refuses a folder for which git uses a different top level. It also does not list a folder without a `.git` entry. Sub-repo detection does not count a `.git` folder without `HEAD`. Run `git init` in the folder or remove it from `planning.sub_repos`. (#8113)
