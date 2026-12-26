---
type: Fixed
pr: 7771
---
**`review-lane invoke` only plans the lane it is about to run** - invoking another reviewer no longer prints the OpenCode 2.x reasoning-effort notice, and an unknown slug still reports `unknown lane` with the same exit code without planning the whole roster. (#7646)
