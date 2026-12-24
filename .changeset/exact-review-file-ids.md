---
type: Fixed
pr: 7416
---
**On Windows, a review file swapped for another during the check is no longer read by mistake** — `/gsd-review` and `/gsd-code-review` compared rounded file ids, so two files with nearly equal ids could count as the same one.
