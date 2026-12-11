---
type: Added
pr: 7006
---
**`state prune --keep-recent-quick N` keeps the newest N Quick Tasks rows and moves the older ones to STATE-ARCHIVE.md** — opt-in; rows move verbatim under a copy of the table header, directory-less `/gsd-fast` rows included, and a run with only this option needs no phase position. `N` follows the `--keep-recent` rule: a whole number >= 0 in ASCII digits (`0` moves every row); anything else is refused as a usage error. Without it `state prune` is unchanged. It refuses while a quick-task batch has a pending item, or a failed or blocked item whose own row (its quick id and description) is already in STATE.md (a resume completes it; other failed and blocked items do not block it), or a BATCH.json it cannot read (a FIFO or device there is refused, never waited on). Rows appended without a quick id after a prune get the next free number, and W031's remedy names the option.
