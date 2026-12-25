---
type: Fixed
pr: 0
---
**The open-items audit lists the same archived items whichever workstream is active** — with `--ws` or `GSD_WORKSTREAM` set, `audit-open` left out the root archive and the other workstreams' archives, so a milestone could close with items still open, and `audit-uat` left out the root archive. An item from a workstream's archive is now labelled `<workstream>/<version>` under `--ws` too: a stored `--archived-milestone v3.0 --ws api` becomes `--archived-milestone api/v3.0`. `audit-open acknowledge` also refuses a `--file` that is a path for UAT, verification, context-question and deferred items. (#7419)
