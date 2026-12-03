---
type: Fixed
pr: 5620
---
**`/gsd-phase --insert` now documents and forwards `--sibling`, and accepts a decimal after-phase** — inserting after a decimal phase nests by default (`15.2` -> `15.2.1`) and `--sibling` joins the parent level (`15.3`), except under bracket phase ids, which refuse the nested form; an empty after-phase or description, or a failed insert, now stops with an error before any STATE.md step. (#5583)
