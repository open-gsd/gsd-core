---
type: Fixed
pr: 7075
---
**The Project Skills table in the generated `CLAUDE.md` shows block-scalar and quoted skill descriptions as their text** — a `SKILL.md` description written as a folded or literal block scalar (`>`, `|`, `>-`, `|-`, `|+`) or as a quoted string no longer shows the YAML indicator or the quotes, and a block scalar keeps the text after a blank line. A plain description (unquoted, starting on its key line) keeps its text as before, ` #` included; any other description is read as YAML, like the package's other skill readers, and a description YAML reads as empty (`description: # note`) shows an empty cell. (#7039)
