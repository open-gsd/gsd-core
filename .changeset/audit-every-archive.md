---
type: Fixed
pr: 0
---
**The open-items audit lists the same archived items whichever workstream is active** — with `--ws` or `GSD_WORKSTREAM` set, `audit-open` left out the root archive and the other workstreams' archives, so a milestone could close with items still open, and `audit-uat` left out the root archive; both also skipped a suffixed archive such as `v1.0-rc1-phases`. An item from a workstream's archive is now labelled `<workstream>/<version>` under `--ws` too: a stored `--archived-milestone v3.0 --ws api` becomes `--archived-milestone api/v3.0`. `audit-open acknowledge` asks for the folder name when two phases share a number, and refuses a seed id that several open seeds carry. Linked archive folders are named and not followed, a report or summary that is a link is left out so that `acknowledge` cannot overwrite another file through it, an active scope that links outside `.planning` is refused, and a category that could not be read is no longer reported as clear. (#7419)
