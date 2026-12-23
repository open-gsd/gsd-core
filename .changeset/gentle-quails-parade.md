---
type: Fixed
pr: 7006
---
**Quick Tasks writers find the table the parser reads** — `quick-tasks-append` and `quick-batch complete` add the row after the last row of the Quick Tasks table, where they used to add it after the last line starting with `|` anywhere in the section, so a second table, a `|` note or a commented-out row further down no longer receives it. When a blank line or other text splits the table, the rows below the gap are its rows too: the new row goes below the last of them, its number and the check for a row that is already there cover them, `quick-batch resume` sees them, and `quick-tasks-migrate` converts them with the rest of the table. `milestone archive-quick` (and `milestone complete --archive-quick`) and `quick-tasks-migrate` find the header the way the parser does, as the first line with two `|`: a one-pipe prose line before the table (`| note`, a lone `|`) is no longer taken for the header.
