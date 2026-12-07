---
type: Fixed
pr: 7049
---
**drift reports a file added at the repository root as a new file, not a new directory** — `engine.py` at the root was listed under `New directories`, sending the operator looking for a directory that does not exist; it now appears under `New files at the repository root`, with the same dedup priority. (#6236)
