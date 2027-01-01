---
type: Fixed
pr: 7779
---
**`phases list --include-archived` reads archived plans and summaries** — the command looked for archive labels under the live `phases/` directory instead of reading the archived files.
