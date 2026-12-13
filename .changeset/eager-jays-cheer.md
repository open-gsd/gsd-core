---
type: Fixed
pr: 7103
---
**`generate-claude-md --auto` no longer skips unedited sections as manually edited** — a managed section now counts as edited only when it differs both from what the generator would write for it now and from the fallback text written while its source document was missing, compared the way the write persists it, and a section that already holds that text is left as it is, so hand-written text around it keeps its spacing, within the limits that docs/CONFIGURATION.md describes (#7040).
