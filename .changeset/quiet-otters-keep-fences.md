---
type: Fixed
pr: 7367
---
**Markdown writes now keep the lines of fenced code blocks as given** — `generate-claude-md` and other writes added blank lines around `#` comments, after list lines and inside longer or `~~~` fences, and collapsed blank-line runs, changing copied code. (#7119)
