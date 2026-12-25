---
type: Fixed
pr: 0
---
**A code-review finding can no longer end the structural findings block early** — a fallow finding whose path or quoted source held `</structural_findings>` closed the block in the reviewer prompt, and on macOS a byte that is not valid UTF-8 left the block empty; the closing tag is now escaped in any case or spacing and the report is read byte for byte (#7422).
