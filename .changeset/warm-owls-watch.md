---
type: Fixed
pr: 7104
---
**The planner stall watch can wait in one background call on hosts that offer `run_in_background`** — each 300 s foreground cycle outlived Claude Code's 120 s Bash timeout and its foreground `sleep` block, so `/gsd-plan-phase` never received the watch result. (#6409)
