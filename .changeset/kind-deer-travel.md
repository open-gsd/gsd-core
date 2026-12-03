---
type: Fixed
pr: 5620
---
**`/gsd-phase --insert` now documents and forwards `--sibling`, and accepts a decimal after-phase** — inserting after a decimal phase nests by default (`15.2` -> `15.2.1`) and `--sibling` joins the parent level (`15.3`), except under bracket phase ids, which refuse the nested form. (#5583)

Insert-phase now stops with an error on an empty after-phase or description, on a failed `phase.insert`, and on a `--ws` without a parsable name. It reads `--ws=name`, and a tab after `--ws`, as the workstream.
