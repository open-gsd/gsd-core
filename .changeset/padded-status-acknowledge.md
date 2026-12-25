---
type: Fixed
pr: 7502
---
**Acknowledging a verification report or a seed with a padded `status:` now takes effect** — the status was stored with its spaces, so the item stayed open. Outside verification reports, a bare `status:` line no longer crashes `audit-open` or `audit-uat` or hides other items, and a status that is a list no longer hides its own. A verification report with a status the scan refuses is no longer reported as acknowledged. (#7357)
