---
type: Fixed
pr: 7031
---
**`verify-summary` no longer reports a home-relative or variable-prefixed path as missing** — a path in a SUMMARY.md that starts with `~` or a shell variable (`~/.gitconfig`, `$HOME/x`, `${HOME}/x`, `$XDG_CONFIG_HOME/x`) was looked up under the project root, so a file that exists was reported missing, the summary failed, and each such path used one of the two probe slots, which could hide a real missing file named later. Such paths are now skipped the way an absolute path outside the project already is; they are not expanded, so the check still never looks outside the project. (#7024)
