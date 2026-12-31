---
type: Added
pr: 6246
---
**`/gsd-complete-milestone` can remind you to run a security audit before closing.** Opt in with `workflow.security_audit_phase` (default `false`). When the key is on and the milestone shows no evidence of a security audit, the close prints a non-blocking reminder. The reminder is tool-agnostic. It suggests whatever audit skill or tooling is installed. It reports "no audit tooling available" rather than fabricating results. With the key off, the close is unchanged (#6222).
