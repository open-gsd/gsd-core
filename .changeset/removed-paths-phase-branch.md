---
type: Fixed
pr: 7345
---
**Removal-only and mixed commits now get phase-branch handling and notices** — with `branching_strategy: phase`, a commit naming its phase files only through `--files-removed` said nothing about the phase branch. The phase is now read from `--files` first, then from `--files-removed`. (#7058)
