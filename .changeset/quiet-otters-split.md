---
type: Fixed
pr: 7354
---
**`/gsd-phase --insert` accepts valid input under zsh** — on shells such as the macOS default it stopped with "Both phase number and description required", because the typed arguments were split with a bash-only option. (#6968)
