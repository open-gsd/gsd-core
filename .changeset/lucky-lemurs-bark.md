---
type: Fixed
pr: 7213
---
**`milestone complete` no longer writes every SUMMARY one-liner into MILESTONES.md** — the entry now drops exact repeats, keeps the first of each and preserves the order. A new `--accomplishments-file <file>` carries the curated 4-6 list that `/gsd-complete-milestone` asks for. The file is a size-capped JSON array of strings, and the command validates it before it changes anything. The workflow takes the one-liners from `milestone complete --dry-run`, so the list holds only the phases that the command counts for that milestone. A SUMMARY file that should give a one-liner but gives none is now named in a warning. It passes the file on every `milestone complete` call that archives, unless no SUMMARY has a one-liner to list. The JSON result keeps the raw one-liner list. (#6175)
