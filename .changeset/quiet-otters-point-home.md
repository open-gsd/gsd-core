---
type: Fixed
pr: 7371
---
**`phase complete` now warns when it overwrites the position of another phase that still shows as executing** — with two sessions in one working tree and a phase still claimed, this used to happen silently. A project-code id and the bare number also no longer count as two phases. (#6996)
