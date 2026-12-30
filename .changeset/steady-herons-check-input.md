---
type: Fixed
pr: 0
---
**On Pi, the GSD guards check the complete input of a tool call** — the hooks got only the first 1,048,576 characters of a longer field; the bridge now refuses a call with a longer `path`, `content`, `command`, `pattern`, `glob` or joined `edit` text, names the field and the limit, and asks for smaller calls. (#7966)
