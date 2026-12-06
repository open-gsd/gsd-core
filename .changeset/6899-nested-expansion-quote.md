---
type: Security
pr: 0
---
**The secret-read guard no longer mis-tokenizes `${V:+"${V##…}"}`** — the word scanner ended the outer expansion at the inner `}`, so the next `"` swallowed the rest of the line: GSD's own verify-phase-goal line was refused as a `secret-read`, and a read after such an expansion (`echo ${X:+"${X##*/}"}; cat .env`) was hidden and allowed; the expansion is now closed as the shell reads it, and the text a first-brace close would expose is scanned too, and an expansion that never closes is still refused (#6899).
