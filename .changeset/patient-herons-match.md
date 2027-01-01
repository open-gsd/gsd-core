---
type: Fixed
pr: 8180
---
**The secret-read guard no longer stops on a Grep file filter with many wildcards** — for some very short filters, the check took many seconds, and each added wildcard made it about 2.5 times slower. The guard now compares the filter with each protected name in one pass. Each filter that got an answer before gets the same answer. (#7983)
