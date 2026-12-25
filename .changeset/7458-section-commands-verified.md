---
type: Fixed
pr: 0
---
**The STATE.md section commands no longer cut other text, and say what they changed** — `state add-blocker`, `state add-decision` and `state add-roadmap-evolution` removed the words "none" or "none yet" from the middle of existing sentences; now only a placeholder that stands alone in a section without entries goes. `state resolve-blocker` removes the whole entry, including the lines that continue it, accepts `*` and `+` bullets, and keeps other text in the section. `state record-metric` keeps the text below an empty table and escapes `|`. These five commands now report `updated`, as `state record-session` already did, and list what they left alone under `skipped`. A write that would change anything outside its section, such as an entry text with a `## Heading` line, a `**Status:** …` line or an unclosed code fence, now exits 1 and leaves STATE.md unchanged; before, it reported success. (#7458)
