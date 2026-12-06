---
type: Added
pr: 7041
---
**Autopause Stop hook: ask for a pause at the context threshold and run the clear command once the handoff settles** — a long unattended run had nothing that asked it to pause before context ran out or that cleared the session after the handoff was written. The new `gsd-pause-hook.js` Stop hook (default off, `autopause.enabled`) asks the session to run `/gsd-pause-work` once context used reaches `autopause.threshold_used_pct`, at most once per `autopause.request_interval_minutes` and never on a hook-triggered continuation, then, when the session's role-keyed handoff pair is settled, records a per-process pending file and starts the user's `clear_command` detached exactly once. Nothing happens unless the capability is enabled; a hook crash never blocks a session. (#7027)
