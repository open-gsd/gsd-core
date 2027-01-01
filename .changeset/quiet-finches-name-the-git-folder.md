---
type: Fixed
pr: 8151
---
**A symbolic link no longer gives GSD the wrong git folder** — A link can lead to a folder below the top of a repository. When GSD started there, for example with `--cwd`, it could name the wrong `.git` folder. That folder belonged to another repository, or it was not there. `query project-context` showed that path. (#7888)
