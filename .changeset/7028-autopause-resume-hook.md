---
type: Added
pr: 7063
---
**Autopause resume hook: after `/clear`, claim the paused role's handoff and inject it as session context** — a cleared unattended session started empty even though the Stop hook had written a handoff and recorded a pending resume. The new `gsd-resume-hook.js` `SessionStart(clear)` hook (default off, `autopause.enabled`) acts only on the pending record for its own Claude Code process: it claims the role's handoff slot, runs the user's `claim_command`, consumes the handoff through `state session-resume`, commits the removal when the files are tracked and clean, runs `context_command`, records `resumed.<host_pid>.json` and injects the handoff, a `STATE.md` excerpt and the command output. Nothing happens unless the capability is enabled; a hook crash never blocks a session. (#7028)
