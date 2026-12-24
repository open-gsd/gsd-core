---
type: Fixed
pr: 7378
---
**Adding or removing a phase with `--ws <name>` now changes that workstream** — the phase was added to, or deleted and renumbered in, the root or the active workstream roadmap instead. The STATE note follows the same workstream, the removal commit takes only that workstream's directory, special characters in a phase name are no longer run by the shell, and `--ws <name>` is no longer part of the phase description. (#7117)
