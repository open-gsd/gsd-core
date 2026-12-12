---
type: Fixed
pr: 7118
---
**`audit-uat` and `audit-open` recognize leading status keywords with trailing details and split H1-only `deferred-items.md` lists** — `normalizeStatusKeyword` (`src/uat.cts`, shared by `src/audit.cts`) matches the leading status keyword across all resolved/acknowledged checks so entries like `status: resolved 2026-11-27 — abc1234` are no longer reported as unresolved, and `splitDeferredHeadingEntriesDetailed` treats level-1 `# ...` document titles without deeper headings as containers so bullets under them are evaluated individually. (#7046)
