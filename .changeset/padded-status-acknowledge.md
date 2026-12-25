---
type: Fixed
pr: 0
---
**Acknowledging a verification report or a seed with a padded `status:` now takes effect** — `audit-open acknowledge` reported success, but a quoted status with leading or trailing spaces was stored with them, so the item stayed open on every later scan. A seed with an empty `status:` line also crashed the command; it is now acknowledged as `dormant`. (#7357)
