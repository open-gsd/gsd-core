---
type: Fixed
pr: 5424
---
**`state planned-phase` reads a frontmatter `current_phase: null` or `~` as no recorded phase** — it read the string `null`, so a replan of the same phase reset the plan position as if the phase had changed. The phase is now read from the STATE.md body. (#5320)
