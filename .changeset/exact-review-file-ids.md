---
type: Fixed
pr: 0
---
**A review file swapped for another during the check is now refused on Windows too** — `/gsd-review` and `/gsd-code-review` compared file ids as rounded numbers, so on Windows two neighbouring files could count as the same one.
