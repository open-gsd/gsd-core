---
type: Fixed
pr: 8165
---
**`commit-to-subrepo` and `/gsd-new-workspace` check each sub-repo folder before they use it** — `commit-to-subrepo` skipped a listed folder that sub-repo detection did not find. It now stops with an error that names the folder. `/gsd-new-workspace` refuses a folder for which git uses a different top level. Its create steps run git only in the source repository and in the new copy. They ignore inherited variables such as `GIT_DIR`. `/gsd-pr-branch` says why it skips a folder. With a workstream, its `sub_repos` list wins over the root list. Detection does not count a `.git` folder without `HEAD`. Run `git init` in the folder or remove it from `planning.sub_repos`. (#8113)
