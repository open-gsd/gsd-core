---
type: Fixed
pr: 6950
---
**`state planned-phase` says a rerun that changes nothing is up to date** — its "transition was a no-op" warning blamed only unrecognised `Current Position` labels. The warning now names an already up-to-date STATE.md first. (#6950)
