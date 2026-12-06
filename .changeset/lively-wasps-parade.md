---
type: Fixed
pr: 7075
---
**The Project Skills table in the generated `CLAUDE.md` shows block-scalar and quoted skill descriptions as their text** — a `SKILL.md` description written as a folded or literal block scalar (`>`, `|`, `>-`, `|-`, `|+`) or as a quoted string no longer shows the YAML indicator or the quotes, and a block scalar keeps the text after a blank line. The description is now read as YAML, like the package's other skill readers, so in an unquoted description a ` #` starts a comment; quote the description to keep that text. (#7039)
