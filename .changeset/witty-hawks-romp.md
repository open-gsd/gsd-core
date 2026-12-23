---
type: Fixed
pr: 7211
---
**`roadmap update-plan-progress` now inserts a missing plan row into the right `Plans:` list** — a `####` sub-heading, or a `#` line inside a fenced block, between the `**Plans:**` summary and the `Plans:` list no longer strands the row above it, and a `**Plans:**` count placed after a sub-heading is rewritten; insertion, the count, detection and the write gate now share one phase scope, which a fenced `# Phase N` line no longer ends and which keeps a custom id such as `SETUP-2` literal. A `Plans:` line inside a fenced example is no longer taken for the list. The phase heading is now read as Markdown reads it: `# Phase N` and `### [tag] Phase N` are written to, and `###Phase N` with no space is reported as `missing_phase_details`. Other verbs keep their phase scope. (#6169)
