---
type: Fixed
pr: 0
---
**Removal-only and mixed commits now get phase-branch handling and notices** — with `branching_strategy: phase`, a commit naming its phase files only through `--files-removed` said nothing about the phase branch. The phase now comes from every declared path, as it does for `--files`. (#7058)
