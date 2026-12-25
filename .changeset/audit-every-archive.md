---
type: Fixed
pr: 0
---
**The open-items audit lists the same archived items whichever workstream is active** — with `--ws` or `GSD_WORKSTREAM` set, `audit-open` left out the root archive and the other workstreams' archives, so a milestone could close with items still open, and `audit-uat` left out the root archive. An item from a workstream's archive is now labelled `<workstream>/<version>` under `--ws` too: a stored `--archived-milestone v3.0 --ws api` becomes `--archived-milestone api/v3.0`. When two phase folders share a number, `phase` is the folder name and `audit-open acknowledge` asks for it, taking only a `--file` the audit reads for that category. Folders and reports linked to outside where they belong are no longer read, and a skipped folder is named in a warning. (#7419)
