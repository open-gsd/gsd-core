---
type: Fixed
pr: 7006
---
**Quick Tasks writers find the table the parser reads** — `quick-tasks-append` and `quick-batch complete` add the row after the Quick Tasks table they parsed (its header and the pipe lines right below it), where they used to add it after the last line starting with `|` anywhere in the section, so a second table or a `|` note further down no longer receives it. Rows that a blank line cuts off from the table still count as its rows: the new row goes after the last of them, as before. `milestone archive-quick` (and `milestone complete --archive-quick`) and `quick-tasks-migrate` find the header the way the parser does, as the first line with two `|`: a one-pipe prose line before the table (`| note`, a lone `|`) is no longer taken for the header.
