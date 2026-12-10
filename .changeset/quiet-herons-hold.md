---
type: Changed
pr: 6928
---

**Breaking: a `ref.command` hook handler gets no phase argument after some rejected `--phase` values** — It gets none when `--phase` drops as `ESCAPES_ROOT`, `DIR_MISMATCH` or `INVALID_TOKEN`, or when `--phase-dir` comes without `--phase` (`PHASE_DIR_ALONE`), where it always got the host's `${PHASE_NUMBER}` before; the other four drops keep the host's `${PHASE_NUMBER}`. A custom phase id outside `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (a `+`, `@`, `#` or non-ASCII character, or more than 64 characters) drops as `INVALID_TOKEN`, so its `ref.command` handler gets no phase argument either. So does a token that normalizing would cut, such as `5abc`, unless `phase_naming` is `custom`. The dispatch contract now checks the host's `${PHASE_NUMBER}` against that pattern, also for a render without `--phase`: an unset or non-matching value passes no phase argument, where the handler got `--phase "${PHASE_NUMBER}"` before. (#4030)
