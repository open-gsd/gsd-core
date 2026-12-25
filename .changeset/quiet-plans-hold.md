---
type: Fixed
pr: 7499
---
**A `blocked` or `halted` plan no longer releases a shared requirement** — a requirement declared by several plans could read `Complete` in `REQUIREMENTS.md` although one of them had stopped, because any SUMMARY counted as finished. (#7319)
