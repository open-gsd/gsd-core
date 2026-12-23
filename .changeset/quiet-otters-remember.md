---
type: Fixed
pr: 7370
---
**Updating only the last-activity date keeps the activity description** — `state update "Last Activity" <date>` cut the description from the body line and deleted `last_activity_desc`, while reporting it preserved. `state patch "--Last Activity" <date>` dropped the description the same way. (#6922)
