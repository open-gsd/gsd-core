---
type: Fixed
pr: 7234
---
**`/gsd-review` accepts `--phase=N` and stops on a `--phase` or `--ws` it cannot use** — `--phase=03` and `--ws=name` were ignored, so the review ran against the current phase and workstream, and `--phase --codex` took `--codex` as the phase number. `--phase=N` now works; `--ws=name`, a repeated `--phase` or `--ws`, a misspelt flag such as `--phases`, a phase or workstream value with characters other than letters, digits, `.`, `_` and `-` (which was silently cut short, so `--ws foo:bar` reviewed workstream `foo`; a `--ws` name may be written inside one pair of quotes, a `--phase` value may not), a flag glued to the word before it (`x--phase 4`), and a `--phase` or `--ws` with no usable value now stop the review with an error naming the form to use.
