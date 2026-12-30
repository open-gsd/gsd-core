---
type: Fixed
pr: 0
---
**On Pi, the GSD guards check the complete input of a tool call** — the hooks got only the first 1,048,576 characters of a longer field. The bridge now refuses a call with a longer field. It also refuses a longer joined `edit` text. The reason names the field and the limit, and asks for smaller calls. OpenCode and Kilo now also refuse a call when a hook prints more than 8 MiB. On all three hosts, a hook exit status stays the result, also beside a spawn error. A block that a hook prints before it stops also holds. For a hook after the tool, OpenCode and Kilo show a refusal as an error, because the tool already ran. They now also refuse a call when the secret read guard reaches its time limit. A hook that gives no answer is reported one time. (#7966)
