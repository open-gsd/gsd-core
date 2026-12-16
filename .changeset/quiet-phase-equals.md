---
type: Fixed
pr: 0
---
**`/gsd-review` accepts `--phase=N` and `--ws=name`, and stops when `--phase` or `--ws` has no value** — `--phase=03` and `--ws=name` were ignored, so the review ran against the current phase and workstream, and `--phase --codex` took `--codex` as the phase number. Both forms now work, and a `--phase` or `--ws` with no usable value stops the review with an error.
