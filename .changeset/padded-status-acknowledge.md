---
type: Fixed
pr: 0
---
**Acknowledging a verification report or a seed with a padded `status:` now takes effect** — `audit-open acknowledge` reported success, but a quoted status with leading or trailing spaces was stored with them, so the item stayed open on every later scan. A bare `status:` line also crashed the command and, outside seeds, made the scan hide every other item of its category; such a file is now listed and acknowledged like one with no status, and a verification report whose status the scan refuses is no longer reported as acknowledged. A bare `result:` line in a UAT file no longer hides the other UAT gaps, and a `title:`, `priority:` or `area:` that is not text no longer stops the report. (#7357)
