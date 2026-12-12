---
type: Fixed
pr: 7096
---
**A fix-report heading that names several findings is now reconciled** — when one commit fixed two findings and the fixer wrote `### CR-01, CR-03: …`, the disposition gate dropped the heading without a note and left both findings `open` in the committed ledger. Each id is now reconciled and title-checked against its own part of the heading, and a heading in any other multi-id shape is named on the verdict line.
