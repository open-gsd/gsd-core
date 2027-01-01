---
type: Fixed
pr: 0
---
**A symbolic link no longer gives GSD the wrong git folder** — When GSD started in a link to a folder below the top of a repository, for example with `--cwd`, it could name the `.git` folder of another repository, or a `.git` folder that was not there. `query project-context` showed that path. (#7888)
