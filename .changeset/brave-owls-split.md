---
type: Fixed
pr: 7033
---
**verify-summary probes each path of a backtick span that names several paths** — a span such as `` `src/a.py src/b.py` `` was probed as one joined path that can never exist, so both files were reported missing; each whitespace-separated path is now checked on its own. (#6233)
