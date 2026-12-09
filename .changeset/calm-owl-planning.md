---
type: Fixed
pr: 7126
---
**Planning one phase while another executes no longer makes the planned phase current** — `state planned-phase` rewrote the current phase, its name and the Phase line while the Plan and Status lines still described the executing phase; it now leaves the executing phase's record alone, records the planned phase on an `Also planned:` line and reports `current_phase_kept`. (#6509)
