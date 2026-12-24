---
type: Fixed
pr: 7376
---
**Fixed findings no longer stay open because the fix report shortened their titles** — the code fixer could cut a long finding title in REVIEW-FIX.md, so the disposition ledger could not match it to REVIEW.md. The fixer is now told to copy each finding's id and title verbatim and in full. (#7064)
