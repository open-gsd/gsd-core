---
type: Added
pr: 7006
---
**`state prune --keep-recent-quick N` keeps the newest N Quick Tasks rows and moves the older ones to STATE-ARCHIVE.md** — opt-in; rows move verbatim under a copy of the table header, directory-less `/gsd-fast` rows included, and a run with only this option needs no phase position. Without it `state prune` is unchanged. It refuses while a quick-task batch has an unfinished item or a BATCH.json it cannot read (a FIFO or device there is refused, never waited on). `quick-batch` now reads BATCH.json the same way. A batch whose BATCH.json is a FIFO or a device fails with `unable to read BATCH.json for batch <id>: ENXIO: <path> is not a regular file — refusing to read it`, where it used to block (FIFO) or report invalid JSON (device). For a directory there, the same prefix is followed by `EISDIR: <path> is a directory` in place of Node's own EISDIR text. Rows appended without a quick id after a prune get the next free number, and W031's remedy names the option.
