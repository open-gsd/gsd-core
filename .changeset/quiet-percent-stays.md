---
type: Fixed
pr: 0
---
**`progress.percent` in STATE.md is no longer removed by a write that changes no progress counter** — when the phase scope could not be read as complete (for example, no ROADMAP.md), commands such as `state record-session`, `state session-resume`, `state add-decision` and `state sync` kept the four counters but dropped the percentage, and the status-line bar disappeared. (#7266)
