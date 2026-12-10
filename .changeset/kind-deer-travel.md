---
type: Fixed
pr: 6970
---
**`/gsd-phase --insert` now documents and forwards `--sibling`, and accepts a decimal after-phase** — inserting after a decimal phase nests by default (`15.2` -> `15.2.1`) and `--sibling` joins the parent level (`15.3`), except under bracket phase ids, which refuse the nested form. (#5583)

**Insert-phase now inserts into the `--ws` workstream and stops on bad input** — `--ws <name>` never reached `phase.insert`, so the phase went to another planning root than the state updates; an empty after-phase or description, a failed `phase.insert` and a nameless `--ws` stop with an error, `--ws=name` and a tab after `--ws` read as the workstream, and `--sibling` in any position is a flag removed from the description and the roadmap-evolution note. (#6970)
