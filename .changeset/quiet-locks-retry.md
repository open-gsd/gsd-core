---
type: Fixed
pr: 6954
---
**A second writer no longer fails with "Another writer holds the ledger lock" while the first is releasing it on Windows** — the shared lock primitive returned "held" at once when its exclusive create failed with `EPERM` or `EBUSY` (a lockfile being deleted, or held open by a scanner), refusing a `windows append` or a consent write that a short wait would have completed; those two codes now back off and retry inside the existing attempt budget for the callers that wait (the ledger and consent writers; the capability-lifecycle lock still refuses at once by design), and every other create error is still fatal; a persistent `EPERM` (a genuine permission denial) now costs that bounded wait, about two seconds for the ledger and consent writers, before the same refusal. (#6953)
