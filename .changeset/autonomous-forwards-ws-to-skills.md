---
type: Fixed
pr: 0
---
**`/gsd-autonomous --ws` now audits and completes the named workstream, and every skill it invokes receives it** — the workflow passed the workstream to its queries but to none of the skills it invoked, so discuss, plan, execute, review and the milestone lifecycle acted on the active workstream and could report missing archive files. The manager, execute-phase, verify-work and discuss-phase (assumptions mode) workflows now pass it to the skills they invoke too. (#7110)
