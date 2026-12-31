---
type: Fixed
pr: 8139
---
**GSD uses a `sub_repos` folder only when it is its own git repository** — git answered for other folders from the parent project. Thus `commit-to-subrepo` committed into the parent. `commit-to-subrepo` and `pr-subrepo` now stop with an error that names the folder. `/gsd-pr-branch` skips it and says why. Release tagging and the gates do not use it. `/gsd-new-workspace` refuses a folder for which git uses a different top level. It also does not list a folder without a `.git` entry. Sub-repo detection does not count a `.git` folder without `HEAD`. With a workstream, its list wins over the root list, also in the older `sub_repos` spelling. `/gsd-new-workspace` and the companion step of `/gsd-pr-branch` ignore inherited variables such as `GIT_DIR`. The create steps of `/gsd-new-workspace` run git only in the source repository and in the new copy. Run `git init` in the folder or remove it from `planning.sub_repos`. (#8113)
