---
type: Fixed
pr: 7211
---
**`roadmap update-plan-progress` now inserts a missing plan row into the right `Plans:` list** — a `####` sub-heading, or a `#` line inside a fenced block, between the `**Plans:**` summary and the `Plans:` list no longer strands the row above it, and a `**Plans:**` count placed after a sub-heading is rewritten; insertion, the count, detection and the write gate now share one phase scope, which a fenced `# Phase N` line no longer ends and which keeps a custom id such as `SETUP-2` literal. Other verbs keep their phase scope. (#6169)
