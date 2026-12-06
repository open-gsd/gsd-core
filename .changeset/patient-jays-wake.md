---
type: Fixed
pr: 7032
---
**verify-work reads the commit claim from the SUMMARY templates' indented `actuals:` field** — the column-0 pattern never matched a templated SUMMARY, so the #3968 commit-claim reconciliation was silently downgraded to the legacy warning. (#6230)
