---
type: Fixed
pr: 7986
---
**A workflow block that does not find a launcher now stops** — before, the block read the failed call as a result, a setting, a state or a gate answer. It now prints an error and stops. A gate step halts, also with `onError: skip`. The status `127` of your own test command keeps its meaning. The API coverage step and `/gsd-code-review` load no file from the project when they find no install folder. (#7875)
