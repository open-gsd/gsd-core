---
type: Fixed
pr: 7464
---
**`progress.percent` in STATE.md is no longer removed by a write that changes no progress counter** — when the phase scope could not be read as complete (for example, no ROADMAP.md), commands such as `state record-session`, `state session-resume`, `state add-decision` and `state sync` kept the four counters but dropped the percentage, and the status-line bar disappeared. `phase complete` and `milestone complete` also replaced the stored counters with raw directory counts there. A write no longer rewrites the body `Progress:` line from a percentage it only carried over; without a `.planning/phases/` directory the line changes only when the persisted percentage differs from the stored one. (#7266)
