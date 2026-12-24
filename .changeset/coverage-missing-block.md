---
type: Fixed
pr: 7406
---
**A SUMMARY that lists deliverables without a coverage block is now reported** — `uat classify-coverage` returns `missing_block: true` when `## Accomplishments` lists an item and no `coverage:` block exists. Items inside code or comments do not count. verify-work names that SUMMARY and still takes the legacy path. The executor agent now requires `coverage` for phase plans and fails its self-check on `missing_block`. (#6658)
