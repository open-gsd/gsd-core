---
type: Added
pr: 7072
---
**`/gsd-pause-work` arms autopause, `/gsd-autopause` operates it, and the context monitor gives one signal** — with autopause on, the context monitor used to tell the session to run `/gsd-pause-work` itself while the Stop hook also asked for the pause, and there was no way to ask for a pause now, keep a session out of the clear, or see what autopause had recorded. `/gsd-pause-work --request-now` now arms a pause for the session's next stop and `--keep-session` skips the clear for it; the new `/gsd-autopause` command reports `status`, arms `request` or `keep`, and lists the newest `logs`. With autopause on, the context monitor says the pause is automatic instead of asking the session to write the handoff; with it off the text is unchanged and `/gsd-pause-work` prints how to turn autopause on. Docs add the autopause feature page, the contract reference and a how-to for unattended pause and resume. (#7029)
