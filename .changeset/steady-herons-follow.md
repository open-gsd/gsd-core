---
type: Fixed
pr: 7846
---
**`/gsd:code-review --fix` fixes the workstream it reviewed** — with `--ws <name>`, the fix pass ran on the root phase of the same number and could apply that phase's findings. It now gets the workstream, also with `--auto` and `--all`. The `/gsd:code-review` commands that the review and the fix pass suggest name it too. (#7467)
