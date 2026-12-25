---
type: Fixed
pr: 7424
---
**Acknowledging a lone-CR `VERIFICATION.md` now records the report's real status** — `audit-open acknowledge` read the frontmatter of a file with lone-CR line endings from the raw text, found none, stored `status: unknown` and prepended a second frontmatter block, so the next scan no longer counted the report as open or as acknowledged. A lone-CR file is now read and spliced in the same normalized frame the scanners use. (#7418)
