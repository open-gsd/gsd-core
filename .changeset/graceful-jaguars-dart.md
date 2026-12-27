---
type: Changed
pr: 7676
---
**Installed files and messages name each command in the form your runtime registers** — on pi and Kimi CLI that is `/skill:gsd-<command>`, on Codex `$gsd-<command>`, elsewhere `/gsd-<command>`; some installed texts and warnings showed a form the runtime does not accept. The command text changes in these JSON fields, for Codex, pi and Kimi CLI: `command` (smart-entry actions), `recommended_actions[].command` (`init manager`), `message` and `fix` (`validate health`), `rendered` and `fragment.inline` (`loop render-hooks`), `verification_next_command` (`init progress`, `init verify-work`) and `handoff_commands.*` (`init onboard`). The `phase complete` warnings also change on every runtime, including Claude Code. (#6054)
