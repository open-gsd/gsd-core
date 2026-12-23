---
type: Fixed
pr: 7369
---
**"Work on it now" records the whole todo move in its commit** — the commit added the file under `completed/` but left the removal from `pending/` staged, so HEAD listed the todo twice. File names containing spaces are now committed too. (#7182)
