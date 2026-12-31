---
type: Fixed
pr: 0
---
**Code review keeps your flags and gives fallow findings to the reviewer** — Before, the findings of fallow reached no reviewer (#7552). The `--fix --auto` loop lost its pass count and its file list in a new shell (#7610). A flag that you typed could be lost or ignored without a message (#7696). Now the workflows read your arguments one time and keep them in a run record. An unknown flag is refused. The copy loop of `/gsd-update --sync` is gone, because the refusal of a sync between runtimes (#3025) made it unreachable. (#7878)
