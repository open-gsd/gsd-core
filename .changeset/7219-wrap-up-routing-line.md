---
type: Fixed
pr: 7451
---
**A newly added routing line from `/gsd:spike --wrap-up` or `/gsd:sketch --wrap-up` no longer gets lost** — it could land inside a generated section of CLAUDE.md, where `generate-claude-md` dropped it or reported the section as edited by hand. A new line now goes outside the `GSD:` markers, and the generated file says which text is generated. (#7219)
