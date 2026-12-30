---
type: Fixed
pr: 0
---
**OpenCode and Kilo refuse a call when the secret read guard reaches its time limit** — before, the call continued. The plugins also refuse a call when a hook prints more than 8 MiB. For a hook after the tool, a refusal shows as an error, because the tool already ran. On Pi, OpenCode and Kilo, a block that a hook prints always holds. A hook that does not finish is reported one time, with the cause. (#7966)
