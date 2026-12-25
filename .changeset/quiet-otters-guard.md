---
type: Fixed
pr: 7512
---
**A code-review finding can no longer end the structural findings block early** — a fallow finding whose path or quoted source held `</structural_findings>` closed the block in the reviewer prompt; the closing tag is now escaped in any case, with blanks or non-ASCII characters around the slash. On macOS, a byte that is not valid UTF-8 also left the block empty when the raw report was embedded because the normalizer could not run. An escape that fails now prints a warning instead of leaving an empty block (#7422).
