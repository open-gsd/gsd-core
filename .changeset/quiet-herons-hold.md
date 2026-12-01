---
type: Changed
pr: 5265
---

**A `ref.command` hook handler gets no phase argument when the render rejects `--phase`** — It gets none when `--phase` drops as `ESCAPES_ROOT`, `DIR_MISMATCH` or `INVALID_TOKEN`, or when `--phase-dir` comes without `--phase` (`PHASE_DIR_ALONE`), where it always got the host's `${PHASE_NUMBER}` before; the other four drops keep the host's `${PHASE_NUMBER}`. A custom phase id outside `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (a `+`, `@`, `#` or non-ASCII character, or more than 64 characters) drops as `INVALID_TOKEN`, so its `ref.command` handler gets no phase argument either. (#4030)
