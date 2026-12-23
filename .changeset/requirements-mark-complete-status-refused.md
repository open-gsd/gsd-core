---
type: Fixed
pr: 7339
---
**`requirements mark-complete` names the Status that refused a requirement** — a requirement whose traceability row reads `Blocked` or `Deferred` was reported in `not_found`, the same as an ID that appears nowhere. It is now listed in a new `status_refused` field as `{requirement, status}`, and `not_found` keeps only IDs with no row. The row lookup now finds the requirement table by its ID column, so a catalog, a fenced example or a risk table above it no longer supplies the status or takes the write. An ID that matches more than one row changes nothing and is listed in `status_refused` with the reason `ambiguous requirement row`. `phase complete` and `requirements revert-phase` use the same lookup; `revert-phase` lists an ambiguous ID in a new `refused` field. A checked requirement with no row in a headingless table of descriptions moves from `already_complete` to `table_unmatched`. (#6651)
