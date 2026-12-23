---
type: Fixed
pr: 0
---
**`phase complete` now warns when it overwrites the position of another phase that is still executing while another session's phase is still claimed** — with two sessions in one working tree, this used to happen silently. (#6996)
